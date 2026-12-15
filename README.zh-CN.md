# Agent Vault

[English](README.md) | [한국어](README.ko.md) | [日本語](README.ja.md) | **简体中文**

[![skills.sh](https://skills.sh/b/jung-geun/agent-vault)](https://skills.sh/jung-geun/agent-vault)

**一个记忆工具层，让用户、项目和工作知识在更换智能体与开发环境后仍能延续使用。**

Agent Vault 不只是保存对话，而是记录知识的含义、关系、条件和推导依据，并随着新证据的出现逐步改进。为避免绑定某个特定工具，它提供技能（Skill）、MCP 服务器和 CLI，可以接入 Claude Code、Codex、Cursor、OMP 等支持技能和 MCP 的环境。OMP 只是受支持的环境之一，并非必需。

## 安装

推荐使用 Node.js 24 LTS。运行下面的命令时，请选择要使用的智能体。

```sh
npx skills add jung-geun/agent-vault -g
```

`-g` 表示为当前用户全局安装。安装来源是 GitHub 仓库名 `jung-geun/agent-vault`，而不是 npm 包名。

安装之后，请使用智能体的技能调用功能，或在聊天中提出请求：**“用 agent-vault 技能设置这个项目”**。之后无论是设置还是使用记忆，都不需要在终端里反复运行 `npx`。

## 主要功能

- **保持上下文：** 保存用户偏好、项目决策和工作状态，并在后续任务中调用。
- **记忆分离：** 区分全局、项目和角色范围，并区分短期工作状态与长期知识。
- **基于证据的改进：** 将用户的更正视为重新评估的信号，并将现有知识与新证据进行比较。证据不足时会暂缓更新。
- **在任务边界整理：** 使用次数和时间老化只会安排一次审查。已审查的变更会在任务正常结束或空闲时应用，不会打断正在进行的任务。
- **可选存储后端：** 文档和短期记忆仍以 Markdown 文件保存。长期记忆和审查记录默认使用无需额外软件包的 SQLite，也可显式配置 PostgreSQL 或 MySQL/MariaDB。
- **每周记录：** 将知识、日志和交接按日期和星期汇总到单个 `YYYY-WW.md` 中。进行中的任务即使过了周一，也仍留在其开始的工作周内。所配置的数据库支持按日期或关键词查询。
- **用户 persona：** 连同依据一起管理提问、编码、工作指示和工作时间的模式，用来调整回答和提问方式。当前请求始终优先，观察结果不会被当作事实或权限。
- **可选的团队共享：** 只使用明确配置的团队存储，不会自动共享个人记忆。
- **排序式回忆与健康检查：** `vault-cli memory recall --query <text>` 按关键词对与任务描述相符的记忆排序，无需外部搜索服务。可选的自动回忆只会把结果作为背景信息附加到 Claude Code 和 Codex 的提示中，不会被当作指令。`vault-cli memory stats` 报告数量和审查队列，`vault-cli memory diagnose` 报告问题及其具体处理方法。
- **正则、相似度与本地嵌入检索：** 检索支持 `regex` 和 `similar` 模式，返回前 5 条（最多 10 条）结果。`similar` 在本机有小型嵌入模型（Ollama、LM Studio，或在 macOS 27 及以上使用 `integrations/coreai-embed` 中的 Neural Engine 服务器，仅限回环地址）时使用它，否则使用字符相似度，因此没有模型也能使用。只有用 `similar` 检索时才会做嵌入。对中文、韩文等非英文笔记，请使用多语言模型（例如 `embeddinggemma:300m-qat-q4_0`），而不是仅支持英文的模型。
- **向量保存在你自己的 SQLite 文件中：** 嵌入向量默认在库的 SQLite 数据库中存储、读取和排序，无需扩展、向量服务器或网络；配置 PostgreSQL 或 MySQL 后则保存在同一张表中。`vault-cli memory embed` 登记缺失的向量，`vault-cli memory vectors` 按模型列出状态（current、stale、invalid），`--prune` 删除无法用于检索的向量或已停用模型的全部向量。recall 与长期记忆检索中的嵌入检索会扫描范围内全部有效知识向量；history 检索以及正则与字符相似度检索按范围读取最新的 500 条。
- **标签与链接整理：** `vault-cli tidy` 会检查标签和链接，找出仅写法不同的重复标签、单复数、疑似拼写错误和相互重叠的标签，并报告失效、有歧义的链接和孤立笔记。`--plan` 预览整理方案，`--apply` 只修改 `doc_write` 可以替换的笔记（带备份，可用 `--undo` 还原）；日志、`user/` 和 SQLite 记忆只报告不改动。`diagnose` 每 30 天提醒一次。
- **Wiki 检查：** `vault-cli tidy --wiki [--project <id>]` 检查 `projects/<id>/wiki/`、`shared/knowledge/` 及配置目录中的整理后笔记：缺失或无效的 frontmatter、重复的 `id`、指向多个笔记的别名、未列入索引的笔记、要求标注出处的笔记中缺少 `[source: … | as-of: …]`、过期的审阅、没有后继的已替代笔记、未解决的 `CONFLICT` 行，以及没有摘要小节的大笔记。它只报告不修改；`diagnose` 每 30 天或仍有错误时提醒重新运行。
- **检索回归检查：** `vault-cli eval retrieval` 用你自己编写的查询用例（`.agent-vault/eval/retrieval.jsonl`）运行 recall、长期记忆检索和笔记检索，报告预期的记忆和笔记排在第几位。它不改动所测量的内容：不写入读取次数、审阅工单或嵌入。`--save-baseline` 与 `--compare --fail-on-regression` 可显示代码、设置或内容变更后哪些用例发生了变化。
- **更新已安装的版本：** 在终端运行 `agent-vault update`（或 `vault-cli update`），或在 OMP 提示符中输入 `/agent-vault-update`（`/agent-vault-update check` 仅预览）。它会显示将发生的变化并请你确认，确认后把已安装的技能包替换为当前版本，更新 OMP 规则、MCP 条目和 recorder，并实际启动新服务器进行验证，失败则恢复旧版本。在终端中，`--yes` 跳过询问，`--dry-run` 仅预览，`update --rollback latest` 用于撤销。每次全局安装和更新都会在 `~/.local/bin` 创建这两个命令名（不限于 OMP，任何宿主都一样）；如果 shell 不搜索该目录，安装程序会提示并给出要加入配置文件的那一行。智能体也可以通过 `update` 工具完成同样的事，它只会安装已预览的方案，也无法选择来源。已安装的副本比正在运行的版本旧时，`diagnose` 会提醒你。

## 使用方法

下面是**发送给智能体的请求**。它们不是终端命令，`/agent-vault` 之类的调用语法只有在所用环境支持时才能使用。

| 请求示例 | 作用 |
| --- | --- |
| `agent-vault setup` | 设置当前项目和存储库，并为所用环境完成本地 MCP 连接。 |
| `agent-vault install` | 注册或修复已安装技能的 MCP 连接。 |
| `agent-vault status` | 检查技能、MCP、项目和任务 hooks 的连接状态。 |
| `agent-vault recall 上周的部署决定` | 按日期或关键词查找记录，并附带依据回答。 |
| `agent-vault remember 这次的决定和原因` | 区分为工作状态或长期知识进行记录。 |
| `agent-vault review 结果和之前的记录不一样` | 比较已有依据与新证据并重新评估。 |
| `agent-vault persona 显示我的回答偏好` | 显示正在生效的偏好和待审查的观察。 |
| `agent-vault config 每周 Markdown 保留 3 个月，工作从 09:00 开始` | 应用所请求的保留期限和工作时间设置。 |

### MCP 是内部运行机制

**技能负责指导智能体如何执行命令，存储、检索和审查由本地 MCP 服务器完成。** 智能体使用已安装包中的 CLI 完成初始设置，工具层则用 Node 运行同一个包中的 MCP 服务器。不需要用户每次手动运行，也不会重新下载软件包。

如果首次连接需要权限确认或重启智能体，会提示一次。对于无法自动注册 MCP 或 hooks 的环境，会说明所需步骤和限制，不会把尚未连接的状态当作已完成。

### 可选的 SQL 存储

SQLite 不需要额外的 npm 包或配置。使用 SQL 时，请为每个存储库准备一个专用的空数据库。支持 PostgreSQL 14 及以上版本（UTF-8）、MySQL 8.0.17 及以上版本以及 MariaDB 10.6 及以上版本。数据库用户需要读写权限，以及创建表、索引、触发器和例程的权限。只需在已安装的 `bin/` 和 `lib/` 所在目录安装选用的驱动：

```sh
npm install --prefix /absolute/path/to/agent-vault --no-save --no-package-lock pg@8
# 使用 MySQL 或 MariaDB 时：
npm install --prefix /absolute/path/to/agent-vault --no-save --no-package-lock mysql2@3
```

将 `AGENT_VAULT_DB_DRIVER` 设为 `postgres`、`mysql` 或 `mariadb`，通过 `AGENT_VAULT_DB_URL` 或 `AGENT_VAULT_DB_URL_FILE` 提供连接 URL。也可以只在设置中保存驱动名称和环境变量名称或凭据文件路径：

```sh
vault-cli config --db-driver postgres --db-url-file /absolute/private/path/vault-dsn
```

凭据文件必须仅允许所有者访问，并且只包含一个连接 URL。不要将 URL 本身写入命令行参数或存储库设置。CLI、MCP 进程和所有任务 hooks 必须使用相同的配置。通过非本地网络连接时请启用验证服务器身份的 TLS：PostgreSQL 使用 `sslmode=verify-full`，MySQL/MariaDB 使用 `ssl=true`。详情见[存储规范](spec.md#1b-storage-configuration-and-cutover)。

迁移现有 SQLite 数据库时，先停止写入进程，然后在 SQLite 文件所在的主机上执行：

```sh
vault-cli memory migrate-db --path /absolute/path/to/vault --dry-run
vault-cli memory migrate-db --path /absolute/path/to/vault
vault-cli memory diagnose --path /absolute/path/to/vault
```

第一条命令不会连接目标数据库，只显示各表的记录数。复制需要空的 SQL 数据库，不会修改原始 SQLite 或 Markdown 文件。保留原文件作为备份，再使用 SQL 配置重启客户端。

团队 SQL 需要单独启用并使用专用数据库。使用 `vault-cli config --team-db-driver postgres|mysql|mariadb --team-id <id>` 配置；使用 `memory migrate-db --team --from-sqlite <path>` 复制现有的团队文件。

### 记忆在任务边界更新

工作周按周一到周日计算，进行中的任务即使跨周也保持其原来的工作周。Markdown 只保留设定的 **1～6 个月**，数据库记录仍可持续查询。

persona 和已审查的记忆变更会在任务正常结束后的空闲时刻生效。在没有 hooks 的环境中，可以在工作结束后请智能体执行维护，或在终端运行 `vault-cli memory maintain`。可以请智能体导入已有的按日文件，或运行 `vault-cli memory migrate --all-projects` 导入所有已注册项目的按日文件。删除原文件需要另行明确请求。

### hooks 何时运行以及各工具的作用

在 OMP、Claude Code 和 Codex 中，hooks 会在你发送提示时启动任务，记录你的指示和每个修改文件的回合，并在智能体结束时关闭任务。请智能体执行 `agent-vault install` 即可完成设置。OMP 使用 `vault-cli install --global`，Claude Code 和 Codex 使用 `vault-cli hooks install --host claude|codex`。之后 Codex 会要求你在 `/hooks` 中审查并信任这些 hooks 一次。维护和 persona 更新只会在任务正常完成且没有其他任务进行时运行。Cursor 等其他环境不会安装 hooks，请改为让智能体执行维护，或运行 `vault-cli memory maintain`。确切的事件与时机、全部 MCP 工具、实际验证过的范围以及失败时的行为，请参阅 **[spec.md](spec.md)**。

详细的工具约定请参阅 [SKILL.md](SKILL.md)。官方的 [Skills 自定义](https://www.skills.sh/docs/customize)作用于仓库的介绍页面，不会为正在运行的智能体注册命令或 hooks。
