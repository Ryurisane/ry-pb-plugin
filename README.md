# Power BI Control · DSH 插件

让 DSH 里的智能体直接、可重复地操作 Power BI，而不用每次临时拼 PowerShell。

插件提供两条通路：

- **本地 Power BI Desktop**：打开报表、发现本地模型、检查表/列/度量值/关系、执行只读 DAX、刷新整个模型或单张表。
- **Power BI Service（云端 REST）**：列出工作区与项目、在云端数据集执行 DAX、触发刷新并查询刷新历史、把报表导出为 PDF / PPTX / PNG。

## 已注册工具

| 工具 | 用途 |
| --- | --- |
| `pbi_status` | 探测本机 Power BI Desktop、正在运行的报表窗口、本地模型端口、ADOMD/TOM 库及云端凭据是否就绪。 |
| `pbi_open` | 用 Power BI Desktop 打开 `.pbix` / `.pbit` / `.pbip` 文件（省略路径则新建空白报表），等待本地模型端口就绪。 |
| `pbi_model` | 查看本地模型：`summary` 概览、`table` 单表列/度量值/关系、`measures` 度量值检索、`relationships` 关系列表。 |
| `pbi_dax` | 对当前打开的 Power BI Desktop 模型执行只读 DAX 查询（`EVALUATE` / `DEFINE`），限制返回行数并标记截断。 |
| `pbi_refresh` | 刷新当前本地模型或指定表，等待引擎完成；可选择 `full`、`dataOnly` 等 Tabular 刷新类型。 |
| `pbi_service` | 云端 REST 多路入口：`list_workspaces`、`list_items`、`execute_dax`、`refresh`、`refresh_history`、`export_report`。 |

## 安装

- **本地目录安装**：在 DSH 的 **Plugins** 页添加本仓库目录，或使用插件管理器的 `install_bundle`，目标为该目录。
- **GitHub 安装**：从 `github:Ryurisane/ry-pb-plugin` 安装；安装后会在 Profile 中注册 `powerbi-control` 行。
- 本插件只占用自己的 Cordis id 与 `pbi_*` 工具前缀，不与其它 Power BI 插件冲突。

## 本地使用

仓库内附带示例报表 `samples/demo.pbix`（示例文件不随 npm 包内容发布，克隆仓库后可见）。它包含一张中文“销售”表（8 行、4 个业务列）、3 个度量值（总销售额、平均销售额、订单笔数）和一个按产品汇总销售额的柱形图，适合直接用来试用插件。

直接对智能体说目标即可，例如：

> 打开 `samples/demo.pbix`，看看模型里有哪些表和度量值，再按月份算一下销售额，并创建好可以直接引用的查询。

智能体通常会这样调用：

1. 不确定环境时先 `pbi_status`。
2. `pbi_open { "path": "<本仓库 samples\\demo.pbix 的绝对路径>" }`，得到新模型的 `connection.port`（下称 `<port>`）。
3. `pbi_model { "mode": "summary", "port": <port> }`，再用 `pbi_model { "mode": "table", "table": "销售", "port": <port> }` 查看字段与度量值。
4. `pbi_dax { "query": "EVALUATE SUMMARIZECOLUMNS('销售'[地区], \"销售额\", [总销售额])", "port": <port> }`。
5. 需要更新数据时 `pbi_refresh { "table": "销售", "port": <port> }` 或 `pbi_refresh { "port": <port> }`。返回值中的 `persisted: false` 和 `saveHint` 表示刷新只发生在内存中，仍需在 Power BI Desktop 按 `Ctrl+S` 保存。

当且仅当本机只有一个运行中的 Power BI Desktop 模型时，`port` 可以省略；有多个模型时必须传入，否则工具会返回 `MULTIPLE_LOCAL_MODELS` 并列出可用端口。

本地实现要点：

- 仅支持 Windows。已适配本机的 Microsoft Store 版 Power BI Desktop；同时兼容常见的 MSI 安装路径。
- 通过 `msmdsrv.exe` 进程命令行定位 `msmdsrv.port.txt`，不需要手工查端口。
- 直接加载 Power BI Desktop 安装目录自带的 `Microsoft.PowerBI.AdomdClient.dll` 和 `Microsoft.PowerBI.Tabular.dll`。插件不复制、不打包这些微软二进制文件。
- `pbi_open` 的 `path` 必须是绝对路径。它在本地模型可连接、数据库元数据就绪后返回端口；Power BI Desktop 的画布和视觉对象可能还会继续渲染几秒。
- 如果等待时间内本地模型没有就绪，`pbi_open` 返回 `ok: false`、`code: "MODEL_NOT_READY"`、`launched: true`；这表示 Power BI Desktop 已启动但还没准备好。不要重复启动同一文件，稍后用 `pbi_status` 查看模型端口。
- 如果同时打开多个带模型的 Power BI Desktop 窗口，`pbi_model` / `pbi_dax` / `pbi_refresh` 需要传 `port`；端口可从 `pbi_status` 获取。
- Power BI 自动生成的隐藏日期表（`DateTableTemplate_*` / `LocalDateTable_*`）和隐藏行号列会带 `hidden: true`；`counts.visibleTables` / `visibleMeasures` 给出业务可见对象的数量。
- 本地 `pbi_refresh` 只修改正在运行的模型实例。要让刷新后的数据或手动修改落盘，仍需在 Power BI Desktop 中按 `Ctrl+S` 保存报表。
- 插件不自动化点击视觉对象、编辑报表布局；这些界面操作仍交给电脑操作能力或用户完成。`.pbix` 文件不做二进制改写。
- 本次端到端实测使用 `.pbix`；`.pbit` / `.pbip` 按 Power BI Desktop 文件关联方式打开，其中 `.pbip` 需要先在 Power BI Desktop 选项中启用 Power BI Project 预览。
- 数据源刷新失败（凭据缺失、本地文件被移动、数据源不支持刷新）时，会返回结构化错误和排查提示。

## 云端使用

云端工具从 **DSH 主进程环境变量** 读取凭据，二选一。请先让运行 DSH 的进程拿到变量，再用 `pbi_status` 确认 `service.configured` 为 `true`：

- 在同一个终端里先设置变量，再从该终端启动 DSH；或者
- 写入 Windows 用户环境变量（见下方持久化写法），然后 **完全退出并重新启动 DSH**（只关闭窗口不够，需确认托盘/后台进程也退出）。

在 DSH 已经运行后，另开一个 PowerShell 设置 `$env:...` 不会被已经运行的 DSH 读取。

### 方式一：直接提供访问令牌

```powershell
# 仅对随后从当前 PowerShell 窗口启动的 DSH 生效
$env:POWERBI_ACCESS_TOKEN = '<access token with Power BI scopes>'
```

### 方式二：Entra ID 服务主体

```powershell
# 仅对随后从当前 PowerShell 窗口启动的 DSH 生效
$env:POWERBI_TENANT_ID = '<tenant id>'
$env:POWERBI_CLIENT_ID = '<app client id>'
$env:POWERBI_CLIENT_SECRET = '<client secret>'
```

写入当前 Windows 用户的环境变量（设置后完全重启 DSH）：

```powershell
[Environment]::SetEnvironmentVariable('POWERBI_TENANT_ID', '<tenant id>', 'User')
[Environment]::SetEnvironmentVariable('POWERBI_CLIENT_ID', '<app client id>', 'User')
[Environment]::SetEnvironmentVariable('POWERBI_CLIENT_SECRET', '<client secret>', 'User')
```

插件使用客户端凭据流换取 `https://analysis.windows.net/powerbi/api/.default` 令牌，并在主机进程内缓存到过期前。令牌和密钥不会出现在工具参数、返回值、日志或报错中。

Power BI 管理端通常还需要：

- 在服务主体所属应用的 Power BI API 权限上授予管理员同意（按需要授予 `Workspace.Read.All`、`Dataset.Read.All`、`Dataset.ReadWrite.All`、`Report.Read.All` 等应用权限）。
- 在 Power BI 管理门户启用“允许服务主体使用 Power BI API”，并把服务主体加入目标工作区。
- 对 `execute_dax`，租户需启用“数据集执行查询 REST API（Dataset Execute Queries REST API）”集成设置；服务主体执行的查询受该 API 的租户限制约束。
- 导出 API 的可用格式与容量/租户设置有关；失败时按返回的 `code` 和 `hint` 检查权限与容量。

可选环境变量：

| 变量 | 作用 |
| --- | --- |
| `POWERBI_EXPORT_DIR` | 未传 `outputPath` 时的导出目录；默认写入系统临时目录下的 `dsh-powerbi-exports`。 |
| `POWERBI_API_BASE` | 覆盖 REST 基地址；默认 `https://api.powerbi.com/v1.0/myorg`，可用于主权云或测试。 |
| `POWERBI_AUTHORITY_HOST` | 覆盖令牌颁发机构；默认 `https://login.microsoftonline.com`。 |

`outputPath` 指向文件（建议带扩展名），或指向已存在目录/以路径分隔符结尾的目录；目标文件已存在时会被覆盖，不传则使用带时间戳的文件名。导出时传入绝对路径可把文件落到工作区，例如：

```json
{ "action": "export_report", "workspaceId": "<id>", "reportId": "<id>", "format": "PDF", "outputPath": "<你的导出目录>\\月度经营.pdf" }
```

## 工具示例

列出工作区并按名称筛选：

```json
{ "action": "list_workspaces", "search": "销售" }
```

查看工作区中的数据集，然后执行 DAX：

```json
{ "action": "list_items", "workspaceId": "<workspace-id>", "itemType": "Dataset" }
{ "action": "execute_dax", "workspaceId": "<workspace-id>", "datasetId": "<dataset-id>", "query": "EVALUATE ROW(\"行数\", COUNTROWS(Sales))" }
```

触发刷新并查看历史：

```json
{ "action": "refresh", "workspaceId": "<workspace-id>", "datasetId": "<dataset-id>" }
{ "action": "refresh_history", "workspaceId": "<workspace-id>", "datasetId": "<dataset-id>", "top": 5 }
```

云端 `refresh` 是异步提交：成功结果包含 `accepted: true`、`completed: false` 和 `pollHint`。请用 `refresh_history` 再确认最终是否刷新成功，不要把“已接受”当成“已完成”。

`list_workspaces` 和 `list_items` 每次最多取回 200 项；返回 `truncated: true` 时搜索和过滤只覆盖这第一页。项目较多时需要拆分搜索条件或使用 Power BI 网页端/其他 API 继续翻页。

## 行为边界与安全

- DAX 入口只接受以 `EVALUATE` 或 `DEFINE` 开头的只读计算查询；本地与云端都不会把 DAX 当作 DDL/TMSL 执行。
- `pbi_refresh` 和云端 `refresh` 会改变模型数据；云端导出会创建并下载文件。调用前由智能体按用户意图判断是否执行。
- 云端 API 路径使用 `encodeURIComponent` 构造，`outputPath` 必须是绝对路径。
- 云端请求从建立连接到读取响应体共用同一超时与取消范围：单次请求超时返回 `REQUEST_TIMEOUT`，DSH 取消工具调用时返回 `ABORTED`；`pbi_service` 的工具级上限为 600 秒，覆盖导出轮询与文件下载的最坏预算。
- 错误结果除了 `code`、`error`、`hint`，还会把 `requestId`、`status`、`missing`、`exportId`、`reportId` 等附加字段完整渲染给智能体，便于排错；其中不包含访问令牌或客户端密钥。
- 本地桥接脚本以 UTF-8 请求文件传参，避免中文路径、引号和换行在 PowerShell 命令行中的转义问题。

## 开发与验证

```powershell
cd <本仓库目录>
node --check index.js
node --test test/service.test.mjs
# 打开 samples/demo.pbix 后，可对真实本机模型运行集成检查：
node test/local.integration.mjs
```

当前自动化测试覆盖：REST 各动作的请求路径/请求体/分页截断/错误映射、错误渲染字段完整性、请求取消信号传递、令牌缓存与服务主体换取、导出轮询与文件落盘、敏感信息不回显、工具注册生命周期。`test/local.integration.mjs` 另对真实 Power BI Desktop 模型检查模型读取、DAX、截断标记、错误映射与表刷新。
