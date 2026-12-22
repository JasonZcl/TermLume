# 诊断报告与问题反馈

登录后打开「设置 → 关于 → 诊断与反馈」（Settings → About → Diagnostics and feedback）。可以直接反馈问题，也可以先查看并保存一份诊断报告。

## 保存一份诊断报告

1. 在出现问题后点击 **预览诊断报告**。如果是检查更新失败，建议先在同一页点一次 **检查更新**，等检查结束再预览。
2. 阅读预览中的 JSON。点击 **保存诊断报告**，在系统对话框里选择本机的新文件，例如下载目录下的 `TermLume-diagnostics.json`。不能覆盖已有文件或写入 TermLume 数据目录。
3. 取消保存不会创建文件。保存时写入的内容与预览一致。如果排查期间切换了账号、工作区或更新渠道，请重新预览，以便获取新的状态。

这是一份本机生成的纯文本文件。TermLume 不会自动上传，也不会在报告里写入用户名、设备标识、账号、主机信息、凭据、路径、终端内容、日志或错误堆栈。保存位置若属于系统云盘，文件可能由云盘同步。请在分享前检查内容，用完后可自行删除。

## 如何看报告

| 字段 | 含义 |
| --- | --- |
| `schema`、`application`、`version` | 报告格式、程序名和正在运行的桌面版本 |
| `platform`、`systemVersion`、`architecture` | 操作系统类型、系统版本和客户端进程架构 |
| `dotnetVersion`、`sshNetVersion`、`language` | .NET 运行时版本、SSH.NET 程序集版本、当前界面语言 |
| `sync` | 工作区同步状态。已连接为 `connected`，离线为 `offline`，未配置同步为 `disabled` |
| `updates.channel` | 稳定版为 `stable`，测试版为 `preview` |
| `updates.status` | 最近一次更新检查的状态。未检查为 `idle`，出现可用更新为 `available`，已是最新为 `current`，缺少适用安装包为 `missing`，检查失败为 `failed` |
| `updates.delivery` | 有更新时，`browser` 代表通过浏览器下载，`unsigned` 表示当前客户端未启用签名安装。出现 `invalid` 时请停止安装，重新核对版本和文件来源 |

某些状态暂时不可用时会显示 `unknown`。报告不会额外连接主机、查询 GitHub 或主动测试服务可用性。

## 在 GitHub 反馈

点击 **在 GitHub 反馈**，系统浏览器会打开 [TermLume 新建 Issue 页面](https://github.com/JasonZcl/TermLume/issues/new)。TermLume 不会预填描述或附上报告。首次访问可能需要登录 GitHub。

建议用一句话说明具体问题，然后写明操作步骤、预期结果、实际表现、出现频率和客户端版本。诊断报告只需分享与问题有关的字段。**公开提交前，请遮挡截图中的账号、主机地址、文件路径及终端输出。**

无法进入工作区时，可直接从浏览器访问上述链接。涉及安全漏洞时，请遵循[私密报告流程](../SECURITY.md#报告漏洞)，避免公开漏洞细节或真实凭据。
