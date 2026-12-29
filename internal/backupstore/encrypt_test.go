package backupstore

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestEncryptRoundTrip(t *testing.T) {
	const pass = "correct horse battery"
	plain := bytes.Repeat([]byte("PK\x03\x04 node-password "), 20000)
	var sealed bytes.Buffer
	if err := Encrypt(&sealed, bytes.NewReader(plain), pass); err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(sealed.Bytes(), []byte("node-password")) {
		t.Fatal("ciphertext contains plaintext")
	}
	tampered := bytes.Clone(sealed.Bytes())
	tampered[len(tampered)/2] ^= 1

	for _, tc := range []struct {
		name, pass string
		data       []byte
		wantErr    error // nil 表示应成功；errAny 表示任意错误
	}{
		{"正确口令", pass, sealed.Bytes(), nil},
		{"错误口令", "wrong passphrase!", sealed.Bytes(), ErrPassphraseWrong},
		{"缺少口令", "", sealed.Bytes(), ErrPassphraseRequired},
		{"被篡改", pass, tampered, errAny},
		{"被截断", pass, sealed.Bytes()[:sealed.Len()-10], errAny},
		{"未加密的旧备份", "", plain, nil},
	} {
		dir := t.TempDir()
		path := filepath.Join(dir, "b")
		if err := os.WriteFile(path, tc.data, 0o600); err != nil {
			t.Fatal(err)
		}
		err := DecryptFile(path, tc.pass)
		got, _ := os.ReadFile(path)
		switch {
		case tc.wantErr == nil:
			if err != nil || !bytes.Equal(got, plain) {
				t.Errorf("%s: err=%v, content ok=%v", tc.name, err, bytes.Equal(got, plain))
			}
		case tc.wantErr == errAny && err == nil, tc.wantErr != errAny && !errors.Is(err, tc.wantErr):
			t.Errorf("%s: err=%v, want %v", tc.name, err, tc.wantErr)
		case !bytes.Equal(got, tc.data):
			t.Errorf("%s: failed decrypt changed the file", tc.name)
		}
		if left, _ := os.ReadDir(dir); len(left) != 1 {
			t.Errorf("%s: temporary file left behind", tc.name)
		}
	}
	if err := Encrypt(&sealed, bytes.NewReader(plain), "short"); !errors.Is(err, ErrPassphraseTooShort) {
		t.Fatalf("short passphrase: %v", err)
	}
}

var errAny = errors.New("any")

// 口令随种子更换而读不出来时，设置仍是“要加密”，校验必须失败，不能退回明文上传。
func TestEncryptSettingFailsClosed(t *testing.T) {
	seed := bytes.Repeat([]byte{1}, 32)
	raw, err := Config{Encrypt: true, Passphrase: "correct horse battery"}.Marshal(seed)
	if err != nil || bytes.Contains([]byte(raw), []byte("horse")) {
		t.Fatalf("marshal: %v %s", err, raw)
	}
	good, err := Unmarshal(raw, seed)
	if err != nil || good.ValidateEncryption() != nil || good.Redacted().Passphrase != SecretPlaceholder {
		t.Fatalf("good seed: %+v %v", good, err)
	}
	lost, err := Unmarshal(raw, bytes.Repeat([]byte{2}, 32))
	if err != nil || !lost.Encrypt || lost.ValidateEncryption() == nil {
		t.Fatalf("lost seed: %+v %v", lost, err)
	}
}

func TestEncryptedBackupsAreManaged(t *testing.T) {
	for name, want := range map[string]bool{
		"miaomiaowu-backup-20260101-000000.zip":     true,
		"miaomiaowu-backup-20260101-000000.zip.age": true,
		"miaomiaowu-backup-notes.age":               false,
		"mine.zip.age":                              false,
	} {
		if IsManagedBackup(name) != want {
			t.Errorf("IsManagedBackup(%q) != %v", name, want)
		}
	}
}
