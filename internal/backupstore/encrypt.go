package backupstore

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"

	"filippo.io/age"
)

// 备份里有数据库、节点密码和解密用的密钥，离开本机前应当加密。
// 用标准 age 格式(口令模式)，没有面板时也能用 age 命令行解开：age -d -o backup.zip backup.zip.age

const (
	// EncryptedSuffix 加在加密备份的文件名后面。
	EncryptedSuffix = ".age"
	// MinPassphraseLength 备份拿到手后可以离线反复猜口令，太短等于没加密。
	MinPassphraseLength = 12

	ageHeader = "age-encryption.org/v1\n"
	// 派生密钥约占 64MB 内存；默认的 18 要 256MB，小内存服务器会被杀掉。
	encryptWorkFactor = 16
	// 恢复接口在初始化前无需登录，限制它最多用 256MB(age 命令行的默认强度)。
	maxDecryptWorkFactor = 18
)

var (
	ErrPassphraseTooShort = fmt.Errorf("备份口令至少 %d 个字符", MinPassphraseLength)
	ErrPassphraseRequired = errors.New("这份备份已加密，请输入备份口令")
	ErrPassphraseWrong    = errors.New("备份口令不正确")
)

// Encrypt 把 src 加密写入 dst。
func Encrypt(dst io.Writer, src io.Reader, passphrase string) error {
	if len([]rune(passphrase)) < MinPassphraseLength {
		return ErrPassphraseTooShort
	}
	recipient, err := age.NewScryptRecipient(passphrase)
	if err != nil {
		return err
	}
	recipient.SetWorkFactor(encryptWorkFactor)
	w, err := age.Encrypt(dst, recipient)
	if err != nil {
		return err
	}
	if _, err := io.Copy(w, src); err != nil {
		return err
	}
	return w.Close()
}

// DecryptFile 把加密备份就地换成明文；本来就没加密的文件原样保留。
// 内容逐块校验，被截断或篡改时报错，不会留下半份结果。
func DecryptFile(path, passphrase string) error {
	src, err := os.Open(path)
	if err != nil {
		return err
	}
	defer src.Close()
	in := bufio.NewReader(src)
	if head, _ := in.Peek(len(ageHeader)); !bytes.Equal(head, []byte(ageHeader)) {
		return nil
	}
	if passphrase == "" {
		return ErrPassphraseRequired
	}
	identity, err := age.NewScryptIdentity(passphrase)
	if err != nil {
		return err
	}
	identity.SetMaxWorkFactor(maxDecryptWorkFactor)
	plain, err := age.Decrypt(in, identity)
	if err != nil {
		var noMatch *age.NoIdentityMatchError
		if errors.As(err, &noMatch) {
			return ErrPassphraseWrong
		}
		return fmt.Errorf("解密备份失败: %w", err)
	}
	out, err := os.OpenFile(path+".plain", os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer os.Remove(out.Name())
	_, err = io.Copy(out, plain)
	if err = errors.Join(err, out.Close()); err != nil {
		return fmt.Errorf("解密备份失败，文件可能不完整: %w", err)
	}
	_ = src.Close() // Windows 不允许覆盖打开中的文件
	return os.Rename(out.Name(), path)
}
