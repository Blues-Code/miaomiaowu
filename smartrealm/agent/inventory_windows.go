//go:build windows

package main

import (
	"time"
)

// Windows 采集:一次 PowerShell 调用通过 CIM 读出全部信息并输出 JSON。
// PowerShell 冷启动约 0.5~1 秒,所以电池等动态信息也放在这次调用里,随静态信息一起刷新,
// 动态部分(collectPlatformDynamic)只补磁盘之外不需要额外命令的字段。

const winInventoryScript = `$ErrorActionPreference='SilentlyContinue'
$cs=Get-CimInstance Win32_ComputerSystem
$bios=Get-CimInstance Win32_BIOS
$os=Get-CimInstance Win32_OperatingSystem
$cpu=Get-CimInstance Win32_Processor | Select-Object -First 1
$gpu=Get-CimInstance Win32_VideoController | Select-Object -First 1
$sysDrive = if ($env:SystemDrive) { $env:SystemDrive } else { 'C:' }
$disk=Get-CimInstance Win32_LogicalDisk -Filter ("DeviceID='" + $sysDrive + "'")
$bat=Get-CimInstance Win32_Battery | Select-Object -First 1
$full=(Get-CimInstance -Namespace root\wmi -ClassName BatteryFullChargedCapacity | Select-Object -First 1).FullChargedCapacity
$design=(Get-CimInstance -Namespace root\wmi -ClassName BatteryStaticData | Select-Object -First 1).DesignedCapacity
$cycles=(Get-CimInstance -Namespace root\wmi -ClassName BatteryCycleCount | Select-Object -First 1).CycleCount
$mons=@(Get-CimInstance Win32_VideoController | Where-Object {$_.CurrentHorizontalResolution} | ForEach-Object { "$($_.CurrentHorizontalResolution)x$($_.CurrentVerticalResolution) @ $($_.CurrentRefreshRate)Hz" })
[pscustomobject]@{
  serial=$bios.SerialNumber; manufacturer=$cs.Manufacturer; model=$cs.Model; sku=$cs.SystemSKUNumber
  cpu=$cpu.Name; cores=$cpu.NumberOfCores; threads=$cpu.NumberOfLogicalProcessors; gpu=$gpu.Name
  memory=$cs.TotalPhysicalMemory; os=$os.Caption; version=$os.Version; build=$os.BuildNumber
  boot=([DateTimeOffset]$os.LastBootUpTime).ToUnixTimeSeconds(); diskSize=$disk.Size; diskFree=$disk.FreeSpace
  battery=$bat.EstimatedChargeRemaining; batteryStatus=$bat.BatteryStatus; full=$full; design=$design; cycles=$cycles
  displays=$mons; tz=(Get-TimeZone).Id; lang=(Get-Culture).Name
} | ConvertTo-Json -Compress`

func collectPlatformStatic(i *Inventory) {
	parseWinInventory(runCmd("powershell", "-NoProfile", "-NonInteractive", "-Command", winInventoryScript), i)
}

// 电量、磁盘随静态脚本一起刷新(见文件头),这里不再额外起 PowerShell。
func collectPlatformDynamic(*Inventory) {}

// Windows 电量随静态脚本刷新,30 分钟一轮兼顾时效与 PowerShell 开销。
const platformStaticRefresh = 30 * time.Minute

func platformTimezone() string { return "" }
func platformLanguage() string { return "" }
