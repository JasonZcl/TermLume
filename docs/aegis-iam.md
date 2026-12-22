# Aegis-IAM 登录对接

TermLume 启动后必须先登录 Aegis-IAM，才能读取工作空间、管理主机、查看日志或建立 SSH / SFTP 连接。共享核心校验每个工作区请求，Windows 和 macOS 使用同一份认证实现。

当前桌面分发默认连接 `https://iam.leisora.icu`，工作区 API 为 `https://termlume.leisora.icu`。正式 IAM 的公共客户端登记、服务器部署及数据库接入见 [正式部署指南](production.md)。下文同时保留本机测试方法。

## 首次配置

1. 确认正式 `https://iam.leisora.icu` 可访问。使用上一级目录中 `Aegis-IAM` 的本机测试环境时，入口是 `http://localhost:18080`（`aegis-iam-test`）；通过下方环境变量覆盖当前桌面的正式默认值。访问 `/.well-known/openid-configuration` 检查实际 issuer；TermLume 的地址必须与返回的 `issuer` 完全一致。
2. 用有接入应用管理权限的管理员登录 Aegis-IAM，进入「接入应用」，登记以下公共客户端。修改应用时按 IAM 要求完成二次验证。

| 项目 | 值 |
| --- | --- |
| 名称 | TermLume Desktop |
| client ID | `termlume-desktop` |
| 类型 | 公共客户端，不配置 client secret |
| 回调地址 | `http://127.0.0.1:47831/callback/` |
| 允许的 scope | `openid`、`profile`、`email`、`offline_access` |

回调地址包括末尾 `/`，必须逐字一致；不能用 `localhost` 替换 `127.0.0.1`。IAM 当前不支持动态端口或自定义 scheme 回调。端口被占用时，选择另一个大于 1023 的固定端口，并同步修改 IAM 登记和 TermLume 配置。Windows 和 macOS 可登记为同一个公共客户端。

本机 Docker 测试和正式环境均使用公共客户端 `termlume-desktop`，不配置 client secret。两套 IAM 各自登记客户端；重建为空的数据卷仍需登记以上客户端。

通过管理 API 自动登记时，`POST /api/auth/clients` 的请求体已提供为 [aegis-client.json](aegis-client.json)。该接口需要管理员会话访问令牌及近期身份验证，不能用 TermLume 的 OAuth 令牌调用。项目不会读取 IAM 的 `.env` 密码、改写 IAM 配置或自动修改已有应用。

3. TermLume 默认读取可执行文件旁的 `aegis-iam.json`，随 Windows 发布和 macOS 后端一起打包：

```json
{
  "issuer": "https://iam.leisora.icu",
  "clientId": "termlume-desktop",
  "redirectUri": "http://127.0.0.1:47831/callback/"
}
```

开发时修改仓库根目录的同名文件后重新构建。也可以用环境变量覆盖，优先级高于 JSON：

```powershell
# 使用独立 Docker 测试环境；正式分发 JSON 仍保持 HTTPS 地址
$env:TERMLUME_IAM_ISSUER = 'http://localhost:18080'
$env:TERMLUME_WORKSPACE_API_URL = 'http://127.0.0.1:18741'
# 以下两项通常不必修改
$env:TERMLUME_IAM_CLIENT_ID = 'termlume-desktop'
$env:TERMLUME_IAM_REDIRECT_URI = 'http://127.0.0.1:47831/callback/'
dotnet run --project TermLume.Windows
```

macOS 本机开发时在 `desktop` 目录运行 `TERMLUME_IAM_ISSUER=http://localhost:18080 TERMLUME_WORKSPACE_API_URL=http://127.0.0.1:18741 npm start`。正式分发使用源码中的 HTTPS 地址重新打包；从 Finder 启动的应用通常不会继承终端环境变量。普通远程 HTTP 地址、带路径的 issuer 和非 IPv4 回环的回调会被拒绝。不存在关闭登录要求的配置开关。

4. 启动 TermLume，点击「使用浏览器登录」。在浏览器的「应用授权」页核对账号、应用名称和四项权限，点击「同意并继续」，再返回 TermLume。登录最多等待五分钟，可取消并重试。

## 登录和切换账号

| 你想做什么 | 操作 |
| --- | --- |
| 用浏览器里已登录的 IAM 账号 | 点击「使用浏览器登录」。如果默认浏览器里有有效的 Aegis-IAM 会话，直接确认授权即可。 |
| 浏览器还没登录 IAM，或会话已过期 | 同样点击「使用浏览器登录」。按 IAM 提示登录，完成账号要求的多因素验证，再确认授权。 |
| 换一个账号 | 如果已进入工作区，先在「设置 → 账号」退出登录。回到登录页后点击「使用其他账号登录」，在 IAM 输入目标账号的登录信息。 |
| 下次打开时继续使用当前账号 | 直接关闭程序。只要保存的登录凭据仍有效且服务可用，重新打开时会自动恢复。 |
| 启动时看到「重试恢复登录」 | 检查网络和系统凭据存储后点击重试。客户端会重新验证已保存的登录，不会打开浏览器。 |
| 使用中看到「正在重试登录验证」 | 可以继续操作已连接的 SSH，正在传输的文件会继续。请等待自动恢复后再新建连接、发起文件操作或更改配置。 |

**网络中断后能保持多久？** 仅 IAM 暂时不可达时，客户端每隔约 10 秒重试。首次失败后最多保留 60 秒，同时受访问令牌到期时间和上次身份验证成功后 120 秒的限制，按最早到达的时间结束。超时会锁定工作区并关闭连接。如果看到「重试恢复登录」，网络恢复后可点击重试。目标服务器或本机网络断开仍可能中断 SSH 和文件传输。

**为什么过一段时间会要求重新授权？** 当前 Aegis-IAM 默认签发的访问令牌有效期为 10 分钟，TermLume 会自动续期。桌面授权最长持续到原 IAM 登录会话创建后的第 7 天。用已有浏览器会话授权时也沿用原到期时间。主动退出对应 IAM 会话、撤销授权、修改密码或变更多因素验证设置，都可能提前结束登录。

**Chrome 里已经登录，为什么仍提示输入密码？** 请确认 TermLume 打开的 Chrome 个人资料里能直接访问当前 IAM 的账号页面。仅登录 Google 账号、使用另一个 Chrome 个人资料或无痕窗口都不能复用原来的 IAM 会话。普通登录省略 `prompt` 和 `max_age`，仅「使用其他账号登录」发送 `prompt=login`。两种方式都要确认授权。

**共用电脑上请同时退出浏览器中的 Aegis-IAM。** 在 TermLume 退出登录会清除本机 IAM 刷新凭据并请求撤销该应用的授权，浏览器中的 IAM 登录仍可能有效。如曾记住 SSH 凭据，请在退出前到各工作区的「设置 → 连接设置」单独移除。

## 会话与数据

- 使用授权码 + S256 PKCE；核对回调的 state / issuer，通过发现文档和 JWKS 验证 RS256 ID Token 的签名、issuer、audience、nonce、有效期、访问令牌哈希，并核对 UserInfo 的 subject。
- 密码只输入在 IAM 的系统浏览器页面。访问和 ID 令牌只保存在共享后端内存；刷新凭据保存到当前系统用户的 Windows 凭据管理器或 macOS 钥匙串，与 issuer、client ID、账号和应用数据目录绑定。不进入页面、工作区 JSON、日志或命令行，不将 IAM 令牌用作 SSH 密码。旧版本没有保存会话，升级后需要先登录一次。
- 正常关闭程序保留登录；重新打开时无需再次操作浏览器，先使用刷新凭据取得新令牌，校验签名、issuer、audience、有效期和 UserInfo subject 后才开放工作区。退出登录、服务端撤销、刷新凭据过期或验证失败后需要重新登录。IAM 发现端点不可用时不开放工作区，并保留尚未消费的凭据供下次启动恢复。
- 系统凭据访问在线程池执行；同一数据目录仅允许一个进程持有会话锁，避免多实例重放一次性刷新凭据。数据目录的 `.enabled` 标记与 `.lock` 文件不含令牌；清除数据后不会恢复旧登录，下次启动时清理对应的遗留系统凭据。需要立即删除系统凭据时，先在应用内退出登录。系统接口参考：[Windows 通用凭据](https://learn.microsoft.com/en-us/windows/win32/api/wincred/ns-wincred-credentialw)、[macOS 钥匙串](https://developer.apple.com/documentation/security/updating-and-deleting-keychain-items)。
- 启动恢复时读取一次发现文档和公钥。在写出刷新请求正文前移除一次性旧凭据，成功后保存新凭据。正常关闭窗口会等待正在进行的续期完成。刷新请求已发出但结果不确定时，客户端不会重放请求，需要重新登录。
- 启动时系统凭据暂时无法读取、刷新表单发出前连接失败或 UserInfo 暂时不可用时，工作区保持锁定。客户端保留可恢复的刷新凭据。点击「使用其他账号登录」会先清除旧凭据并请求撤销旧授权，避免自动进入原账号。
- 运行中只有短暂的传输故障、HTTP 408、429 或 5xx 可触发上述限时重试。期间暂停工作区 API 请求和新操作，仍允许调整终端大小、确认输出、取消传输、断开连接和退出登录。身份不匹配、授权被拒绝、刷新请求发出后结果不确定时不会继续使用旧授权。
- 客户端每 30 秒检查一次会话，访问令牌临近到期时串行刷新。UserInfo 的校验结果最多缓存 60 秒，远程撤销通常在 60–90 秒内被检测。
- 退出登录、服务端会话失效或用户安全状态变更被检测后，立即禁止工作区请求，关闭 SSH / SFTP 连接并取消传输。等待凭据的旧建连请求不能在退出后继续建立连接。
- 剪贴板读写和私钥选择同样经过共享后端鉴权；异步验证或原生对话框等待期间退出登录、变更账号后，旧请求不能继续写盘或交付敏感结果。
- 「设置 → 账号」显示账号资料并提供退出入口。退出会调用 `/oauth/revoke` 撤销该应用授权。服务不可达时仍清除本机登录，并提示撤销未完成。
- 主机、分组、收藏、最近连接、片段与偏好通过独立业务 API 保存到 PostgreSQL，每个 issuer + subject 拥有独立工作区。私钥路径与本机信任留在各工作区缓存；指纹参考需逐设备核验采用，活动日志可按账号同步，设备授权可独立撤销。旧版文件在确认导入后归属当前账号并保留备份；详见 [PostgreSQL 工作区](postgresql.md)。
- 业务 API 验证 `at+jwt / oauth_access` 的签名、issuer、audience/client ID、有效期及授权声明，并在每次请求中通过 UserInfo 校验实时授权。ID Token 与管理台令牌不能访问业务 API。桌面仍为公共客户端，不需要 client secret。
- 回环监听仅绑定 `127.0.0.1`，只在交互登录期间开启。Windows 使用系统浏览器，macOS 由 Electron 主进程调用系统浏览器；工作台 CSP 继续禁止连接远程认证服务。
- 浏览器回调确认页使用随程序嵌入的深色样式，跟随应用的中英文设置，分别显示已接收、未完成及无效请求。页面不展示回调参数，并在收到响应后清理地址栏中的临时参数；提示切换回应用，关闭标签页被浏览器阻止时显示手动操作指引。样式和脚本仅通过固定内容的 CSP 哈希授权，不依赖外部资源；收到回调不等于认证通过，工作区仍由共享认证核心完成验证后开放。

## 验证

```powershell
dotnet build TermLume.sln -c Release
dotnet run --project tests/TermLume.AuthenticationTests -c Release -r win-x64
node --test tests/authentication-ui.test.cjs tests/snippets.test.cjs
npm --prefix desktop test
npm --prefix desktop run test:backend
npm --prefix desktop run test:iam-outage
npm --prefix desktop run test:desktop
```

认证测试使用随机回环端口和临时 RSA 密钥，不读取 IAM 的真实用户或数据库。覆盖登录前访问限制、回调、签名与声明、授权拒绝、刷新轮换、撤销、取消、端口占用和并发换号。桥接和 Electron 测试在本机完成 PKCE 和签名校验，桥接测试还会结束后端进程，再用同一临时目录启动，验证登录和工作区恢复。

SSH / SFTP 测试需要[开发指南](development.md#安全回归测试)中的隔离 Paramiko 环境。`test:iam-outage` 约需 75 秒，使用本机 SSH、SFTP 服务和模拟 IAM，验证后台校验失败、保留已有连接、拦截新请求和自动恢复。

macOS 上将认证测试的 RID 改为 `osx-arm64` 或 `osx-x64`。Windows 上通过测试不代替 macOS 钥匙串、系统浏览器与回环网络的真机验收。

2026-11-18 已使用公共客户端 `termlume-desktop`，通过共享认证核心连接本地 Docker 环境 `http://localhost:18080`，完成真实授权码 + S256 PKCE、签名 ID Token、UserInfo、系统凭据保存、关闭后恢复、刷新轮换和退出撤销验证；协议联调通过 HTTP 自动化模拟浏览器导航。认证回归 139 项、SSH / SFTP 安全回归 78 项通过；桌面桥接验证了结束进程后重新启动可自动恢复，Electron 隐藏窗口验证了登录门禁、登录回调、账号页、退出和中英文显示。安装器逻辑此前已通过 53 项隔离检查。MFA 账号、系统浏览器完整交互、拒绝授权和管理员远程撤销仍需在实际桌面流程中验收。

客户端协议处理使用 [Duende OIDC Client](https://docs.duendesoftware.com/identitymodel-oidcclient/manual/)，签名验证使用 [Microsoft IdentityModel](https://github.com/AzureAD/azure-activedirectory-identitymodel-extensions-for-dotnet)。服务端协议约定对应上一级项目的 `docs/authentication.md`。

接入后的检查结果、已修复问题和剩余依赖风险见 [2026-11-18 安全检查记录](security-review-2026-11-18.md)。
