package storage

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"database/sql/driver"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// 订阅地址和节点配置在库里只存密文：它们等同于账号凭据，数据库文件单独外泄时不应能直接使用。
//
// 加密是确定性的（nonce 由明文算出），同一内容总得到同一密文，所以唯一约束、
// 按地址查找，以及 Python 采集端 nodes.raw_url = external_subscriptions.url 的联表都照常工作。
// 加解密只发生在本包内，对外的字段始终是明文。例外是 Python 采集端 sampler.py：
// 它要连节点测延迟，自己读密钥解开 clash_config，改动密文格式时两边要一起改。

const (
	sealedURLPrefix = "enc:v1:"
	urlKeyFileName  = "subscription_url.key"
	// URLKeyFileEnv 可把密钥放到 data/ 以外，这样面板自带的备份里就不含密钥。
	URLKeyFileEnv = "SUBSCRIPTION_KEY_FILE"
	// 迁移后旧明文仍可能留在数据库空闲页里；清理完成前保留此标记，下次启动会重试。
	urlScrubSetting = "subscription_url_scrub_pending"
)

// sealedColumns 列出全部加密列，顺序无关。lost 是密钥丢失后 ForgetStoredURLs 填入的内容，
// 空表示换成占位地址。
var sealedColumns = []struct{ table, column, lost string }{
	{"external_subscriptions", "url", ""},
	{"nodes", "raw_url", ""},
	{"nodes", "parsed_config", "{}"},
	{"nodes", "clash_config", "{}"},
	{"nodes", "original_server", "address-lost.invalid"},
	{"subscribe_files", "url", ""},
}

type urlCipher struct {
	aead   cipher.AEAD
	macKey []byte
}

func newURLCipher(seed []byte) (*urlCipher, error) {
	encKey, err := hkdf.Key(sha256.New, seed, nil, "miaomiaowu subscription url enc", 32)
	if err != nil {
		return nil, err
	}
	macKey, err := hkdf.Key(sha256.New, seed, nil, "miaomiaowu subscription url nonce", 32)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(encKey)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	return &urlCipher{aead: aead, macKey: macKey}, nil
}

func (c *urlCipher) seal(plain string) string {
	if plain == "" {
		return ""
	}
	mac := hmac.New(sha256.New, c.macKey)
	mac.Write([]byte(plain))
	nonce := mac.Sum(nil)[:c.aead.NonceSize()]
	return sealedURLPrefix + base64.RawURLEncoding.EncodeToString(c.aead.Seal(nonce, nonce, []byte(plain), nil))
}

func (c *urlCipher) open(stored string) (string, error) {
	encoded, sealed := strings.CutPrefix(stored, sealedURLPrefix)
	if !sealed {
		return stored, nil
	}
	raw, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil || len(raw) < c.aead.NonceSize() {
		return "", errors.New("密文已损坏")
	}
	size := c.aead.NonceSize()
	plain, err := c.aead.Open(nil, raw[:size], raw[size:], nil)
	if err != nil {
		return "", errors.New("无法解密：密钥不匹配或密文已损坏")
	}
	return string(plain), nil
}

// seal 返回写库和按地址查找时使用的形式。
func (r *TrafficRepository) seal(plain string) string {
	return r.urls.Load().seal(plain)
}

type urlScanner struct {
	cipher *urlCipher
	dest   *string
}

func (s urlScanner) Scan(src any) error {
	var stored sql.NullString
	if err := stored.Scan(src); err != nil {
		return err
	}
	plain, err := s.cipher.open(stored.String)
	if err != nil {
		return err
	}
	*s.dest = plain
	return nil
}

// open 用作 Scan 的目标，把库里的密文还原成明文。
func (r *TrafficRepository) open(dest *string) sql.Scanner {
	return urlScanner{cipher: r.urls.Load(), dest: dest}
}

// urlKeyPath 返回密钥文件位置；内存数据库没有文件可依附，返回空。
func urlKeyPath(dbPath string) string {
	if p := strings.TrimSpace(os.Getenv(URLKeyFileEnv)); p != "" {
		return p
	}
	file, _, _ := strings.Cut(strings.TrimPrefix(dbPath, "file:"), "?")
	if file == "" || strings.Contains(dbPath, ":memory:") {
		return ""
	}
	return filepath.Join(filepath.Dir(file), urlKeyFileName)
}

// readURLKey 读取密钥；文件不存在时返回 nil, nil。
func readURLKey(path string) ([]byte, error) {
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("读取订阅地址密钥: %w", err)
	}
	seed, err := hex.DecodeString(strings.TrimSpace(string(raw)))
	if err != nil || len(seed) != 32 {
		return nil, fmt.Errorf("订阅地址密钥文件 %s 内容无效", path)
	}
	return seed, nil
}

// createURLKey 生成密钥并确保已落盘：用它加密的数据一旦提交，密钥就不能再丢。
func createURLKey(path string) ([]byte, error) {
	seed := make([]byte, 32)
	if _, err := rand.Read(seed); err != nil {
		return nil, err
	}
	if path == "" {
		return seed, nil
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, fmt.Errorf("创建订阅地址密钥目录: %w", err)
	}
	tmp, err := os.CreateTemp(dir, "."+urlKeyFileName+"-*") // 权限为 0600
	if err != nil {
		return nil, fmt.Errorf("创建订阅地址密钥: %w", err)
	}
	defer os.Remove(tmp.Name())
	_, err = tmp.WriteString(hex.EncodeToString(seed) + "\n")
	err = errors.Join(err, tmp.Sync(), tmp.Close())
	if err == nil {
		err = os.Rename(tmp.Name(), path)
	}
	if err != nil {
		return nil, fmt.Errorf("写入订阅地址密钥: %w", err)
	}
	if d, err := os.Open(dir); err == nil {
		_ = d.Sync() // Windows 不支持目录 fsync
		_ = d.Close()
	}
	return seed, nil
}

type storedURL struct {
	id    int64
	value string
	lost  string // 见 sealedColumns
}

func listStoredURLs(ctx context.Context, tx *sql.Tx, table, column string) ([]storedURL, error) {
	rows, err := tx.QueryContext(ctx, `SELECT id, `+column+` FROM `+table+` WHERE `+column+` != ''`)
	if err != nil {
		return nil, fmt.Errorf("read %s.%s: %w", table, column, err)
	}
	defer rows.Close()
	var out []storedURL
	for rows.Next() {
		var u storedURL
		if err := rows.Scan(&u.id, &u.value); err != nil {
			return nil, fmt.Errorf("scan %s.%s: %w", table, column, err)
		}
		out = append(out, u)
	}
	return out, rows.Err()
}

// rewriteStoredURLs 把 convert 的结果写回各加密列，返回改动的行数。
func rewriteStoredURLs(ctx context.Context, tx *sql.Tx, convert func(table string, u storedURL) (string, error)) (int, error) {
	changed := 0
	for _, c := range sealedColumns {
		stored, err := listStoredURLs(ctx, tx, c.table, c.column)
		if err != nil {
			return 0, err
		}
		for _, u := range stored {
			u.lost = c.lost
			next, err := convert(c.table, u)
			if err != nil {
				return 0, fmt.Errorf("%s id=%d: %w", c.table, u.id, err)
			}
			if next == u.value {
				continue
			}
			if _, err := tx.ExecContext(ctx, `UPDATE `+c.table+` SET `+c.column+` = ? WHERE id = ?`, next, u.id); err != nil {
				return 0, fmt.Errorf("update %s id=%d: %w", c.table, u.id, err)
			}
			changed++
		}
	}
	return changed, nil
}

// setupURLCipher 载入（首次则生成）密钥，核对库内密文都能解开，再把遗留的明文地址加密。
// 任何一步不对就报错且不改数据：带着错误的密钥继续运行，会让两套密文混在一起。
func (r *TrafficRepository) setupURLCipher(ctx context.Context) error {
	seed, err := r.loadURLKey(ctx)
	if err != nil {
		return err
	}
	c, err := newURLCipher(seed)
	if err != nil {
		return err
	}
	err = r.inTx(ctx, "encrypt subscription urls", func(tx *sql.Tx) error {
		// 用旧版本运行过一段时间的库里，同一用户可能既有某地址的密文又有它的明文。
		type owned struct{ user, url string }
		taken := map[owned]bool{}
		users := map[int64]string{}
		rows, err := tx.QueryContext(ctx, `SELECT id, username, url FROM external_subscriptions`)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var id int64
			var user, url string
			if err := rows.Scan(&id, &user, &url); err != nil {
				return err
			}
			users[id] = user
			taken[owned{user, url}] = true
		}
		if err := rows.Err(); err != nil {
			return err
		}

		changed, err := rewriteStoredURLs(ctx, tx, func(table string, u storedURL) (string, error) {
			if strings.HasPrefix(u.value, sealedURLPrefix) {
				if _, err := c.open(u.value); err != nil {
					return "", fmt.Errorf("%w（密钥文件 %s）", err, r.urlKeyPath)
				}
				return u.value, nil
			}
			sealed := c.seal(u.value)
			if table == "external_subscriptions" && taken[owned{users[u.id], sealed}] {
				// 加一个不影响请求的片段，两条都保留，由用户自己删。
				sealed = c.seal(fmt.Sprintf("%s#duplicate-%d", u.value, u.id))
			}
			return sealed, nil
		})
		if err != nil || changed == 0 {
			return err
		}
		_, err = tx.ExecContext(ctx, `INSERT INTO system_settings (key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE SET value = '1'`, urlScrubSetting)
		return err
	})
	if err != nil {
		return fmt.Errorf("加密库内订阅地址和节点配置: %w", err)
	}
	r.urls.Store(c)
	r.scrubPlainURLs(ctx)
	return nil
}

func (r *TrafficRepository) loadURLKey(ctx context.Context) ([]byte, error) {
	if r.urlKeyPath != "" {
		if seed, err := readURLKey(r.urlKeyPath); err != nil || seed != nil {
			return seed, err
		}
	}
	for _, c := range sealedColumns {
		var n int
		if err := r.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM `+c.table+` WHERE substr(`+c.column+`, 1, ?) = ?`, len(sealedURLPrefix), sealedURLPrefix).Scan(&n); err != nil {
			return nil, fmt.Errorf("check %s: %w", c.table, err)
		}
		if n > 0 {
			return nil, fmt.Errorf("库内订阅地址和节点配置已加密，但找不到密钥文件 %s：请从备份放回；确实丢失时运行 `server subscription-urls forget`，再在面板里重填订阅地址、重新同步或导入节点", r.urlKeyPath)
		}
	}
	return createURLKey(r.urlKeyPath)
}

// scrubPlainURLs 重写数据库文件，清掉空闲页和 WAL 里残留的明文。
// 失败（磁盘不足、被其他程序占用）不影响使用，标记保留，下次启动再试。
func (r *TrafficRepository) scrubPlainURLs(ctx context.Context) {
	var pending string
	if err := r.db.QueryRowContext(ctx, `SELECT value FROM system_settings WHERE key = ?`, urlScrubSetting).Scan(&pending); err != nil {
		return
	}
	if _, err := r.db.ExecContext(ctx, `VACUUM`); err != nil {
		return
	}
	if err := r.Checkpoint(); err != nil {
		return
	}
	_, _ = r.db.ExecContext(ctx, `DELETE FROM system_settings WHERE key = ?`, urlScrubSetting)
}

// ReplaceFiles 在数据库完全停用期间执行 replace（恢复备份时覆盖库文件和密钥），随后重新打开并迁移。
//
// 直接覆盖正在使用的库文件会让旧 WAL 重放到新库上，密钥也会与新库对不上。
func (r *TrafficRepository) ReplaceFiles(ctx context.Context, replace func() error) error {
	conn, err := r.db.Conn(ctx) // 连接池上限为 1，占住它期间其他查询都会等待
	if err != nil {
		return err
	}
	var mode string
	if err := conn.QueryRowContext(ctx, `PRAGMA journal_mode=DELETE`).Scan(&mode); err != nil || mode != "delete" {
		conn.Close()
		return errors.Join(errors.New("数据库正被其他程序使用，未做任何改动，请稍后重试"), err)
	}
	replaceErr := replace()
	// 丢弃这个连接：它的页缓存属于旧文件。连接池会按 DSN 重新打开。
	_ = conn.Raw(func(any) error { return driver.ErrBadConn })
	_ = conn.Close()
	if replaceErr != nil {
		return replaceErr
	}
	return r.migrate()
}

// DecryptStoredURLs 把库内密文还原成明文，供回退到不支持加密的旧版本前使用。运行前须停止服务。
func DecryptStoredURLs(path string) (int, error) {
	return rewriteOffline(path, func(keyPath string) (func(string, storedURL) (string, error), error) {
		seed, err := readURLKey(keyPath)
		if err != nil {
			return nil, err
		}
		if seed == nil {
			return nil, fmt.Errorf("找不到密钥文件 %s", keyPath)
		}
		c, err := newURLCipher(seed)
		if err != nil {
			return nil, err
		}
		return func(_ string, u storedURL) (string, error) { return c.open(u.value) }, nil
	})
}

// ForgetStoredURLs 在密钥丢失后把解不开的地址换成占位地址，解不开的节点配置清空。
// 同一密文换成同一占位地址，订阅与其节点的对应关系保留，重填地址后可继续同步；
// 配置为空的节点不会进入订阅输出，直到重新同步或导入。
func ForgetStoredURLs(path string) (int, error) {
	return rewriteOffline(path, func(keyPath string) (func(string, storedURL) (string, error), error) {
		var c *urlCipher
		if seed, err := readURLKey(keyPath); err == nil && seed != nil {
			if c, err = newURLCipher(seed); err != nil {
				return nil, err
			}
		}
		return func(_ string, u storedURL) (string, error) {
			if !strings.HasPrefix(u.value, sealedURLPrefix) {
				return u.value, nil
			}
			if c != nil {
				if _, err := c.open(u.value); err == nil {
					return u.value, nil
				}
			}
			if u.lost != "" {
				return u.lost, nil
			}
			sum := sha256.Sum256([]byte(u.value))
			return "https://address-lost.invalid/" + hex.EncodeToString(sum[:8]), nil
		}, nil
	})
}

func rewriteOffline(path string, prepare func(keyPath string) (func(string, storedURL) (string, error), error)) (int, error) {
	if _, err := os.Stat(path); err != nil {
		return 0, err
	}
	convert, err := prepare(urlKeyPath(path))
	if err != nil {
		return 0, err
	}
	db, err := openDB(path)
	if err != nil {
		return 0, err
	}
	defer db.Close()
	r := &TrafficRepository{db: db}
	changed := 0
	err = r.inTx(context.Background(), "rewrite subscription urls", func(tx *sql.Tx) error {
		changed, err = rewriteStoredURLs(context.Background(), tx, convert)
		return err
	})
	return changed, err
}
