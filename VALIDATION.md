# 验证记录

日期：2026-12-02（Asia/Shanghai）。插件版本：1.1.0。

## 本次修改

- 宿主 `songs.localLibrary({include_tracks:false})` 返回相对根目录 `music` 时，插件向界面提供并在任务中使用 `/app/music`。
- `package.json` 和插件 `plugin.json` 的版本统一为 `1.1.0`。

## 本次验证

- TypeScript 类型检查：通过。
- 完整测试套件：141/141 通过，0 失败、0 跳过；包括新增的 `music` 自动路径规范化用例。
- Songloft 官方构建器：构建成功，生成 `dist/mp3-loudness.jsplugin.zip`。
- Songloft 官方插件校验：通过。
- 发布打包校验：安装 ZIP CRC、清单版本一致性、入口与归档哈希、静态资源引用和源码 ZIP 完整性均通过；打包结果记录在 `dist/verification.json` 与 `dist/SHA256SUMS.txt`。

## 验收边界

本次没有目标 Songloft 实例地址或凭据，未执行服务器上的上传、启用、播放器显示或音乐扫描验收。自动路径已通过 mock 宿主返回 `music` 的回归用例验证并规范化为 `/app/music`。
