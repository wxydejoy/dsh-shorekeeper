# k20 屏在线心跳

Windows 开着就让 k20 保持亮，并带上 CPU 占用、内存、GPU（有 nvidia-smi 才有显卡占用和温度）。不再经过旧 hub，也不要管理员权限。CPU 温度只有 WMI 热区读得到才带上，读不到手机上那一格就是空的。

锁屏和离开座位不压黑。睡眠、关机、进程退出超过 20 秒，屏再按自己的等待压黑。

地址不写死。这台机一片网卡掉线就会从 `10.14.14.x` 换到 `192.168.0.0/19`（主 WiFi），
所以每一拍失败后脚本会自己重新找 Mac，顺序是：上次成功的地址 → 配置里 `url` 的
origin → UDP `17891` 广播（Mac 用它**和请求同网段的那块网卡地址**回
`K20-HERE http://<ip>:17890`）。找到就记进 `%APPDATA%\k20-desk\endpoint.json`，
下次直接用；再换网就再找一次。心跳统一走 Mac 的 `:17890` 中转口
（`scripts/probe-telemetry-forward.py`，绑 0.0.0.0、免 token），它再转给 dsh 的
`POST /v1/desk`。

## 配置

`%APPDATA%\k20-desk\desk.json`：

```json
{
  "url": "http://10.14.14.117:3090/v1/desk",
  "token": "",
  "interval_sec": 5
}
```

`url` 和 `token` 必填。`token` 与 k20 插件、安卓设置页是同一枚。`url` 现在只当
**首选候选**（在原来那个网段里能直连 dsh 就少一跳），不通就自动发现，不必跟着
IP 改。`interval_sec` 缺省 5，小于 1 按 1。

## 安装

在 Windows 上自更新（Mac 侧中转口直接吐仓库里的脚本）：

```powershell
$d = "$env:LOCALAPPDATA\k20-desk"
iwr -useb http://<Mac的地址>:17890/k20/desk.ps1 -OutFile "$d\desk.ps1"
& "$d\desk.ps1" -Install
```

或者本地已经有脚本时：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\desk.ps1 -Install
```

会做三件事：把脚本拷到 `%LOCALAPPDATA%\k20-desk\`、注册计划任务 `k20-desk`（登录时 Interactive 拉起，SSH 里 `Start-ScheduledTask` 也能活过会话）、并立刻启动一次。自启只走计划任务这一条路，早期版本留在启动文件夹里的 `k20-desk.vbs` 会被删掉——那个文件登录时也会被执行，会和计划任务各拉起一个实例（每 5 秒发两拍、托盘两个图标）。脚本内部还有单实例锁 `Local\k20-desk-heartbeat`，重复启动的实例直接退出。

托盘文字是「k20 屏：在线」或「k20 屏：上报失败」，菜单只有「退出」。

卸掉计划任务、启动项和脚本副本，配置和日志保留：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\desk.ps1 -Uninstall
```

日志在 `%LOCALAPPDATA%\k20-desk\desk.log`。

旧的 `DockHub --probe` / 计划任务 `HelmDockHub` 不再需要：本脚本已直连 `POST /v1/desk` 上报在线与 CPU/内存/GPU。
