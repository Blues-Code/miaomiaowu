//go:build windows

package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// 每个 Windows 用户有自己的计划任务，用户在 Windows 弹窗里确认一次后建立，之后开关 TUN 和开机启动都不再弹窗。
// 任务以这个用户的管理员身份运行 Program Files 里的程序，普通权限的程序改不了那个文件，也改不了任务本身。
const tunTaskPrefix = "CloudRealmTun-"

const (
	exitTUNWrongUser = 10
	tunConfirmLimit  = 5 * time.Minute
	tunConfirmHint   = "确认窗口只显示在这台电脑自己的屏幕上，远程控制时看不到，需要有人在电脑前点“是”"
)

var needsTUNHelper = func(tun bool) bool { return tun && !processElevated() }

var runTUNHelperTask = func() error {
	name, err := tunTaskName()
	if err != nil {
		return err
	}
	return runSchtasks("/Run", "/TN", name)
}

func runSchtasks(args ...string) error {
	cmd := exec.Command(systemTool("schtasks.exe"), args...)
	hideSubprocessWindow(cmd)
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("%w: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func tunTaskName() (string, error) {
	_, sid, err := protectedDir()
	return tunTaskPrefix + sid, err
}

func tunHelperHome(*CoreManager) string { return protectedEngineHome() }

func tunProcessAlive(pid int) bool { _, ok := scanOSProcessTree()[pid]; return ok }

// tunAuthorized 表示用户已经确认过，现在就能用助手启动内核。
func tunAuthorized() bool {
	name, err := tunTaskName()
	if err != nil {
		return false
	}
	for _, p := range []string{protectedProgramPath(), protectedEnginePath()} {
		if _, err := os.Stat(p); err != nil {
			return false
		}
	}
	return runSchtasks("/Query", "/TN", name) == nil
}

func (m *CoreManager) tunNeedsConfirmation() bool { return !processElevated() && !tunAuthorized() }

// ---- 首次授权 ----

// authorizeTUN 请用户在 Windows 弹窗里确认一次。只在用户自己点了开启 TUN 时调用，后台绝不弹窗。
func (m *CoreManager) authorizeTUN(ctx context.Context) error {
	if !m.tunAuthMu.TryLock() {
		return errors.New("正在等待管理员确认。" + tunConfirmHint)
	}
	defer m.tunAuthMu.Unlock()
	if !accountIsAdmin() {
		return errors.New("当前 Windows 账号不是管理员，不能使用 TUN；请继续用系统代理，或改用管理员账号登录")
	}
	_, sid, err := protectedDir()
	if err != nil {
		return err
	}
	exe, args := protectedProgramPath(), "tun-authorize "+sid
	if !isProtectedProgram(currentExe()) {
		// 程序还在用户目录里，本用户的任何程序都能替换它，不能直接给它管理员权限：先装到受保护目录。
		if exe, args, err = m.installAndAuthorizeCommand(ctx, sid); err != nil {
			return fmt.Errorf("准备安装程序失败: %w", err)
		}
	}
	proc, err := runAsAdmin(exe, args)
	if errors.Is(err, windows.ERROR_CANCELLED) {
		return errors.New("没有得到管理员确认，TUN 没有打开。" + tunConfirmHint)
	}
	if err != nil {
		return err
	}
	defer windows.CloseHandle(proc)
	for deadline := time.Now().Add(tunConfirmLimit); ; {
		if ev, _ := windows.WaitForSingleObject(proc, 500); ev == windows.WAIT_OBJECT_0 {
			break
		}
		if ctx.Err() != nil || time.Now().After(deadline) {
			return errors.New("设置管理员助手超时，请重试")
		}
	}
	var code uint32
	_ = windows.GetExitCodeProcess(proc, &code)
	if code == exitTUNWrongUser {
		return errors.New("确认时用的是另一个 Windows 账号；请用当前登录的管理员账号确认")
	}
	if !tunAuthorized() {
		if why := m.readTUNError(); why != "" {
			return errors.New(why)
		}
		return fmt.Errorf("管理员助手没有装好（返回 %d），请先把灵域更新到最新版再试", code)
	}
	log.Printf("core: TUN helper authorized")
	return nil
}

func (m *CoreManager) readTUNError() string {
	var st tunState
	if readTUNFile(m.tunStatePath(), &st) != nil || st.ID != tunAuthorizeID {
		return ""
	}
	return st.Error
}

const tunAuthorizeID = "authorize"

// installAndAuthorizeCommand 用已签名的 install.ps1 装好程序，并在同一次管理员确认里完成授权。
func (m *CoreManager) installAndAuthorizeCommand(ctx context.Context, sid string) (exe, args string, err error) {
	server, err := m.cfg.installerOrigin()
	if err != nil {
		return "", "", err
	}
	if !strings.HasPrefix(server, "https://") {
		return "", "", errors.New("服务器地址不是 https")
	}
	client := directCoreHTTPClient(30 * time.Second)
	sums, err := fetchCoreFile(ctx, client, server+"/agent/SHA256SUMS.txt", 1<<16)
	if err != nil {
		return "", "", err
	}
	sig, err := fetchCoreFile(ctx, client, server+"/agent/SHA256SUMS.txt.sig", 4096)
	if err != nil {
		return "", "", err
	}
	hash, err := signedHash(sums, string(sig), "install.ps1")
	if err != nil {
		return "", "", err
	}
	script := "$env:SR_TUN_USER=" + psQuote(sid) + "; " + elevatedInstallScript(server, hash, oldCustomDir())
	return powershellPath(), "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -EncodedCommand " + encodePowerShell(script), nil
}

// accountIsAdmin 表示这个账号点“是”就能得到管理员权限，不需要输入别人的密码。
func accountIsAdmin() bool {
	const limited = 3 // TokenElevationTypeLimited：管理员账号，但当前是普通权限
	var kind, n uint32
	err := windows.GetTokenInformation(windows.GetCurrentProcessToken(), windows.TokenElevationType,
		(*byte)(unsafe.Pointer(&kind)), uint32(unsafe.Sizeof(kind)), &n)
	return err != nil || kind == limited || processElevated()
}

const tunTaskXML = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
<RegistrationInfo><Description>CloudRealm: run the proxy engine in TUN mode</Description></RegistrationInfo>
<Principals><Principal id="A"><UserId>%s</UserId><LogonType>InteractiveToken</LogonType><RunLevel>HighestAvailable</RunLevel></Principal></Principals>
<Settings><MultipleInstancesPolicy>Parallel</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><AllowStartOnDemand>true</AllowStartOnDemand><Hidden>true</Hidden>
<ExecutionTimeLimit>PT0S</ExecutionTimeLimit><Priority>4</Priority></Settings>
<Actions Context="A"><Exec><Command>%s</Command><Arguments>tun-engine</Arguments></Exec></Actions>
</Task>`

// cmdTUNAuthorize 在用户确认后以管理员身份运行：装好内核，建立这个用户的计划任务。
func cmdTUNAuthorize(args []string) error {
	if !processElevated() || !isProtectedProgram(currentExe()) {
		return errors.New("tun-authorize 只能由已安装的程序以管理员权限运行")
	}
	_, sid, err := protectedDir()
	if err != nil {
		return err
	}
	if len(args) != 1 || args[0] != sid {
		os.Exit(exitTUNWrongUser)
	}
	m, err := tunHelperManager()
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), tunPrepareTimeout)
	defer cancel()
	if err = m.installProtectedEngine(ctx, ""); err == nil {
		err = registerTUNTask(sid)
	}
	st := tunState{ID: tunAuthorizeID, Done: true}
	if err != nil {
		st.Error = err.Error()
	}
	return errors.Join(err, writeTUNFile(m.tunStatePath(), st))
}

func registerTUNTask(sid string) error {
	xml := fmt.Sprintf(tunTaskXML, sid, strings.ReplaceAll(protectedProgramPath(), "&", "&amp;"))
	// 这个用户只能运行任务，不能改它。
	err := runPowerShell(fmt.Sprintf(`$s=New-Object -ComObject Schedule.Service; $s.Connect();
$t=$s.GetFolder('\').RegisterTask(%s,%s,6,$null,$null,3);
$t.SetSecurityDescriptor(%s,0)`, psQuote(tunTaskPrefix+sid), psQuote(xml), psQuote("D:(A;;FA;;;SY)(A;;FA;;;BA)(A;;GRGX;;;"+sid+")")))
	if err != nil {
		return fmt.Errorf("建立管理员助手失败: %w", err)
	}
	return nil
}

// removeTUNTasks 卸载时删掉所有用户的任务。
func removeTUNTasks() error {
	return runPowerShell(`$s=New-Object -ComObject Schedule.Service; $s.Connect(); $f=$s.GetFolder('\');
$n=@($f.GetTasks(1) | ForEach-Object { $_.Name } | Where-Object { $_ -like '` + tunTaskPrefix + `*' });
foreach ($x in $n) { $f.GetTask($x).Stop(0); $f.DeleteTask($x,0) }`)
}

// ---- 助手 ----

// cmdTUNEngine 由计划任务以管理员身份运行。
func cmdTUNEngine() error {
	if !processElevated() || !isProtectedProgram(currentExe()) {
		return errors.New("tun-engine 只能由已安装的程序以管理员权限运行")
	}
	m, err := tunHelperManager()
	if err != nil {
		return err
	}
	return m.serveTUNHelper(context.Background())
}

// tunHelperManager 只带助手用得到的部分。它自己写的文件都放在受保护目录：以管理员身份往用户目录写，
// 会被用户目录里的链接带到别处。
func tunHelperManager() (*CoreManager, error) {
	cfgPath := defaultConfigPath()
	cfg, err := loadConfig(cfgPath)
	if err != nil {
		return nil, err
	}
	cfg.detachOfficial()
	if err := ensureProtectedDirs(); err != nil {
		return nil, err
	}
	home := protectedEngineHome()
	// 助手没有窗口，出错原因只能写进文件；只留最近一次的
	if f, err := os.Create(filepath.Join(home, "tun-helper.log")); err == nil {
		log.SetOutput(f)
	}
	return &CoreManager{cfgPath: cfgPath, cfg: cfg, helperHome: home}, nil
}

// installProtectedEngine 从签名清单安装受保护的内核。已有内核时只换成用户同意过的版本（wantGz），
// 清单里已是更新的版本就先不动，等用户在客户端里确认更新。
func (m *CoreManager) installProtectedEngine(ctx context.Context, wantGz string) error {
	if err := ensureProtectedDirs(); err != nil {
		return err
	}
	engine := coreAsset{name: m.coreAssetName(), path: protectedEnginePath(), perm: 0o755}
	_, serr := os.Lstat(engine.path)
	missing := serr != nil
	if !missing && wantGz == "" {
		return nil
	}
	client := directCoreHTTPClient(120 * time.Second)
	sm, err := m.fetchCoreManifest(ctx, client)
	if err != nil {
		return fmt.Errorf("首次使用需要联网校验一次内核: %w", err)
	}
	gz, err := sm.assetSum(engine.name)
	if err != nil {
		return err
	}
	if r, ok := readCoreRecord(engine.installRecord()); !missing && (gz != wantGz || (ok && r.Gz == gz)) {
		return nil
	}
	raw, err := sm.fetchAsset(ctx, client, engine.name)
	if err != nil {
		return err
	}
	if err := retryFile(func() error { return writeCoreFileAtomic(engine.path, raw, engine.perm) }); err != nil {
		return err
	}
	log.Printf("core: installed verified engine at %s", engine.path)
	return writeCoreRecord(engine.installRecord(), coreRecord{Gz: gz, Raw: sha256Hex(raw)})
}

// syncProtectedEngine 让助手用的内核跟上用户已经更新过的那一份。失败时继续用原来的，不影响开 TUN。
func (m *CoreManager) syncProtectedEngine(ctx context.Context) {
	mine, ok := readCoreRecord(coreAsset{path: m.binaryPath()}.installRecord())
	theirs, _ := readCoreRecord(coreAsset{path: protectedEnginePath()}.installRecord())
	if !ok || mine.Gz == theirs.Gz {
		return
	}
	m.stopTUNEngine()
	if _, err := m.askTUNHelper(ctx, tunRequest{Op: tunOpPrepare, Gz: mine.Gz}, tunPrepareTimeout, func(st tunState) bool { return st.Done }); err != nil {
		log.Printf("core: TUN engine not updated, keeping the previous one: %v", err)
	}
	m.dropTUNRequest()
}

// bindToThisProcess 让内核随助手一起结束，助手被强行结束时也不会留下没人能停的内核。
func bindToThisProcess(cmd *exec.Cmd) error {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return bindError("CreateJobObject", err)
	}
	var info windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	info.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err := windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info))); err != nil {
		return bindError("SetInformationJobObject", err)
	}
	h, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, uint32(cmd.Process.Pid))
	if err != nil {
		return bindError("OpenProcess", err)
	}
	defer windows.CloseHandle(h)
	if err := windows.AssignProcessToJobObject(job, h); err != nil {
		return bindError("AssignProcessToJobObject", err)
	}
	return nil // job 的句柄一直留到助手退出，由系统关闭
}

// cleanTUNHome 删掉含节点凭证的配置；节点选择、日志和状态留着。
func cleanTUNHome() {
	for _, name := range []string{"config.yaml", "providers"} {
		if err := retryFile(func() error { return os.RemoveAll(filepath.Join(protectedEngineHome(), name)) }); err != nil {
			log.Printf("tun-engine: %v", err)
		}
	}
}

var (
	providersSeen  string
	providersKnown bool // 启动内核时已经复制过一遍，第一次只记下样子
)

// refreshTUNProviders 把外部订阅的节点文件同步给正在运行的内核，否则在 TUN 下切换订阅会找不到文件。
func (m *CoreManager) refreshTUNProviders() {
	entries, _ := os.ReadDir(filepath.Join(m.coreDir(), "providers", "files"))
	var b strings.Builder
	for _, e := range entries {
		if st, err := e.Info(); err == nil {
			fmt.Fprintf(&b, "%s|%d|%d\n", e.Name(), st.Size(), st.ModTime().UnixNano())
		}
	}
	sig := b.String()
	if !providersKnown {
		providersSeen, providersKnown = sig, true
	}
	if sig != providersSeen {
		if err := m.copyProviders(protectedEngineHome(), false); err != nil {
			log.Printf("tun-engine: providers: %v", err)
			return
		}
		providersSeen = sig
	}
}

// awaitTUNProviders 在热重载前等助手把节点文件同步过去，最多 3 秒。
func (m *CoreManager) awaitTUNProviders() {
	m.mu.Lock()
	active := m.tunOn && m.running && !processElevated()
	m.mu.Unlock()
	if !active {
		return
	}
	dir := filepath.Join("providers", "files")
	entries, _ := os.ReadDir(filepath.Join(m.coreDir(), dir))
	for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline); time.Sleep(tunPollEvery / 2) {
		same := true
		for _, e := range entries {
			same = same && fileSHA256(filepath.Join(m.coreDir(), dir, e.Name())) == fileSHA256(filepath.Join(protectedEngineHome(), dir, e.Name()))
		}
		if same {
			return
		}
	}
	log.Printf("core: provider files were not passed on in time")
}
