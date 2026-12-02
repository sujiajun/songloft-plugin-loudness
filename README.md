# MP3 响度统一 · Songloft 插件

选择 Songloft 服务端目录中的 MP3，使用宿主已有的 FFmpeg 两遍 `loudnorm` 重新编码，并把结果保存为同名文件。插件不会移动、重命名、覆盖或删除原文件。

## 使用方式

1. 在 Songloft 的“设置 → 插件管理”上传 `dist/mp3-loudness.jsplugin.zip` 并启用。
2. 从插件管理入口打开“MP3 响度统一”，不要直接双击 `index.html`。
3. 选择“Songloft 音乐目录”时，插件会通过宿主的 `songs.localLibrary({include_tracks:false})` 自动读取曲库路径；如果宿主返回相对路径 `music`，插件会按 Songloft 默认挂载规范为 `/app/music`。宿主较旧或只返回相对 `music_path` 时，才需要手动填写实际绝对路径。
4. 选择相对于根目录的子目录；空白表示根目录。可选择是否递归处理。
5. 在“处理方式”中输入目标响度（默认 `-15 LUFS`），并填写输出目录（相对于所选目录，默认 `NEW`）。例如选择 `Albums/华语` 后，默认结果写入 `Albums/华语/NEW`，并保留 `NEW` 下的相对目录结构和原文件名。
6. 先点击“检查目录与工具”，再用“仅分析”确认处理范围。正式生成前勾选确认框。
7. 处理完成后，结果表会列出每个输出文件的相对路径；需要让 Songloft 更新曲库信息时，请在宿主中重新扫描输出目录。

目标输出已存在同名文件时，插件会跳过该文件，绝不覆盖。输出文件生成失败或校验失败时，临时文件会清理，原文件保持不变。

## 音频处理与歌词

- 两遍 `loudnorm`：先测量，再用测量值处理；编码后使用 FFprobe/FFmpeg 独立复测。
- 目标响度由界面输入，范围 `-50` 至 `-5 LUFS`，允许误差 `±0.5 LU`；默认真峰值目标为 `-2 dBTP`。超出 FFmpeg loudnorm 支持范围的值会在开始任务前被拒绝。
- 优先线性增益；关闭“允许峰值限制”时，预计需要动态处理或 FFmpeg 实际回退到动态处理的文件会跳过。
- 默认 `libmp3lame 320 kbps`，可选 V0；低于 32 kHz 的 MP3 使用不超过 160 kbps，保持原采样率和声道。
- 插件在编码前以有界磁盘 I/O 提取原始 ID3v2.3/2.4 USLT/SYLT 歌词帧；编码后将这些帧合并到新文件，并按原始字节逐帧校验，保留多语言、多描述和 SYLT 计时内容。歌词保留不依赖 FFmpeg 的通用元数据映射。
- Songloft FS 单次文件 I/O 上限为 10 MiB。插件只将有界 ID3 前缀交给 FS bridge，不会把完整 MP3 音频读进 QuickJS；Windows 使用系统 PowerShell 流式读写，POSIX 使用系统 `dd`、`sh` 和 `cat`。插件不下载这些工具或额外 FFmpeg 协议。ID3 前缀超过 10 MiB、标签格式损坏、不支持的 ID3 版本或歌词帧无法逐字节恢复时，该文件会报错且不会发布输出。
- MP3 重新编码不是无损处理。建议先对少量副本运行分析并保留独立备份。

## 目录、权限与工具

插件复用宿主已有 FFmpeg/FFprobe，不下载工具。可在高级设置中填写服务器本地可执行文件绝对路径。权限包括：

| 权限 | 用途 |
|---|---|
| `storage` | 保存配置、任务状态与报告 |
| `fs` | 报告和任务状态 |
| `fs:music` | 访问 Songloft 音乐目录 |
| `fs:external` | 访问已授权的外部目录 |
| `command` | 执行 FFmpeg/FFprobe |
| `songs.read` | 获取宿主实际音乐库根目录 |

外部目录必须是插件清单 `externalPaths` 中已授权的目录，并且宿主进程/容器对其具有读写权限。默认安装包不开放任意外部路径；如需使用外部目录，修改清单后重新构建并安装。

## 停止、恢复与报告

关闭页面不会停止服务端任务；“停止任务”会等待当前 FFmpeg 步骤结束。报告分段写入插件数据目录，页面可在任务完成后导出完整 JSON。原文件路径和内容始终保留，输出目录中的同名文件是独立生成结果。

## 开发、测试和构建

建议 Node.js 24 与 pnpm：

```powershell
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm test
pnpm run build
pnpm run validate
python scripts/package_release.py
```

真实音频测试可通过环境变量指定工具：

```powershell
$env:SONGLOFT_TEST_FFMPEG = 'D:\Tools\ffmpeg.exe'
$env:SONGLOFT_TEST_FFPROBE = 'D:\Tools\ffprobe.exe'
pnpm test
```

本地工作区提供 Songloft 同源 FFmpeg 8.0.1 测试工具。测试不会连接真实服务器，也不会修改真实曲库。
