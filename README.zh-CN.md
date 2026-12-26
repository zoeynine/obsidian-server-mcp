# Obsidian Server MCP

[English](README.md) · [简体中文](README.zh-CN.md)

一个面向 **Linux headless / VPS** 的轻量 Obsidian Vault MCP，让 AI 或其他 MCP 客户端可以直接、受约束地读取和修改服务器上的 Vault，而不需要运行 Obsidian Desktop。

它刻意保持薄层：

- Vault 文件系统仍然是事实源；
- 不维护第二套搜索数据库或链接图；
- 不在 MCP 内复制一套部署权限系统；
- 读写使用 Vault-relative path、路径/符号链接保护与精确版本检查；
- 默认由 MCP 记住这条连接最近一次全文读取的版本，覆盖前自动核对、备份。遇到版本冲突会停止写入。
- Linux headless/VPS 是正式支持目标；Windows 仅用于本地开发。

完整 contract、边界和所有细节以 [英文 README](README.md) 为准。这份中文页只做快速导览。

本文的托管版本管理属于当前工作树的未发布改动。
已发布标签沿用各标签自己的文档和工具契约，变化见 [Unreleased](CHANGELOG.md#unreleased)。

## 能做什么

默认提供 **15 个 MCP 工具**。

- 列出、读取 Vault 文件与指定 heading / block / frontmatter；
- 获取 document map，定位可精确读取或修改的结构节点；
- 创建、覆盖、追加与结构化 patch Markdown；
- 对已有文本文件做整文件范围内、唯一命中的精确字符串替换；
- 使用 JsonLogic 搜索 Markdown / path / tags / frontmatter / stat，可通过可选 `scope` 限定目录并选择是否递归；
- 从一篇笔记提取正向链接，沿双链读取 Markdown 笔记、heading 或 block，反查引用，以及按目录检查指向缺失文件的双链；
- 列出 tags；
- 读取图片预览与非 PDF 附件；
- 移动和删除文件，预览并确认整目录移动或改名；
- 按需读取 `obsidian_help`：省略 topic 可查看 Guides 和当前端点的 Tools；按具体工具名（如 `search_query`）查看契约与示例，按功能主题（如 `search`）查看跨工具工作流。text 名称复用同一份工具手册。

其中 `vault_patch`、引用查询、binary delivery、错误语义和预算限制等完整说明都在英文 README 与 `docs/` 中。
`search_query` 和 `search_query_text` 都保留 JsonLogic 的原始求值结果 `result`。
例如，用 `{"query":{"in":["交接",{"var":"content"}]}}` 搜索时，正文命中的笔记还会带上
`matches`，例如 `[{"line":6,"text":"周三交接样机，电源线一起带上。"}]`。
行号从文件第 1 行算起，每篇最多展示前三个不同的命中行。还有命中行时标记
`moreLines: true`。长行围绕首次命中截取连续原文，最多 120 个 UTF-16 单元，
截短时该行带 `truncated: true`。只在前言中命中时仍返回笔记，不附正文。
仅直接查找单行、非空白的字面词提供命中行。属性、标签、路径、正则和组合查询保持原样。
Text 搜索仍返回一个 JSON 文本块，解析一次即可取到原文。
宿主可以为指定目录或文件关闭全库搜索中自动附带的命中行。省略 `scope` 和递归搜索
根目录都属于全库搜索。指定目录后照常显示。此设置只影响预览，文件名和表达式
主动请求的 `result` 保持不变。

遇到前言格式错误或不支持的 YAML，搜索和 `tag_list` 默认在第一篇出错的笔记处停止。
`error.details.filename` 只给出含扩展名的文件名。不同目录可能有同名笔记，
请把文件名告知用户，不要据此打开或修复笔记。

仅搜索支持在 `query` 同级加 `"invalidDocuments":"report"`。这会整篇跳过上述两类笔记，
照计扫描预算，并在 `results` 旁返回 `report`。有跳过时 `complete` 为 `false`。
`evaluated` 包括已求值但未命中的笔记，`skipped` 是跳过总数。若前者为零而后者大于零，
说明全部跳过，无法判断有无命中。`details` 按扫描顺序列出前 20 篇的文件名和原因，
同名分计，超出时标记 `detailsTruncated: true`。报告与命中共用 4 MiB 输出预算。
超限、读取、遍历或求值失败时，整次查询仍然报错。

嵌入式宿主可通过实例选项 `toolProfile: "text"`，将读取、目录、文档结构和搜索
四个工具替换为 `vault_read_text`、`vault_list_text`、
`vault_get_document_map_text` 和 `search_query_text`。这些别名复用原工具的输入、
限制和业务逻辑。text 配置的所有工具都不声明 `outputSchema`、不返回
`structuredContent`，成功结果仍在内部校验；普通数据、帮助和写入回执使用紧凑 JSON。
全文读取分为两个 text 块：第一块是完整元数据与 `textField: "content"`，第二块直接放原样正文。
按行读取和 heading/block 定向读取使用 `textField: "result"`。按行读取返回原文，按标题读取沿用相对层级。
frontmatter 定向读取的所有类型（包括字符串）保持单块 JSON。空正文也保留第二块。
图片、附件保留原生内容块，其元数据移到首个 JSON text 块。
默认 `standard` 和 `text` 配置都保留 15 个工具，操作语义相同。
宿主可让不同入口分别使用两种配置，共用同一份 Vault 依赖。
同一条已认证连接需要跨入口保留读取记录时，复用同一个 `base.forConnection()` store。
不同连接各自保留读取记录。普通 base store 只共享写入协调，不共享读取记录。
HTTP 路由和认证由外部适配器负责。标准 stdio 使用默认配置。
既有 `enableTextRead: true` 保持兼容，可在默认配置下单独追加正文读取工具并保留单块 JSON 契约；
在 text 配置下不会重复注册。
详见 [可选文本读取](README.md#optional-text-only-reading)。

### 顺着链接阅读与正反向查询

假设 `notes/A.md` 写有 `[[notes/B#Decision|这次决定]]`，可以先列出它的正向链接，
再跟读选中的章节，最后反查谁也提到了该章节。

```text
reference_query({"direction":"outgoing","source":{"path":"notes/A.md"}})
vault_read({"link":"[[notes/B#Decision|这次决定]]","sourcePath":"notes/A.md"})
reference_query({"scope":{"directory":"notes","recursive":true},"target":{"path":"notes/B.md","heading":["Decision"]}})
```

正向结果的 `links` 只表示源文实际写过的提及，保留原文、位置和来源版本，
不读取邻居或确认目标存在。同一目标出现两次就保留两处。选择支持的 Wikilink 后，
把 `raw` 交给 `vault_read` 或 `vault_read_text` 的 `link`，把来源路径交给 `sourcePath`。
原有反查的 `scope` 和 `target` 调用保持兼容，只把 `matches` 当作已确认引用，
`uncertain` 可能含与目标无关的项目。按行号可以回到每次提及时的语境。

检查指定目录递归范围内的失效双链，用显式的来源 `scope`，无需指定目标。
全库检查也要显式选择根目录。

```text
reference_query({"direction":"unresolved","scope":{"directory":"projects","recursive":true}})
reference_query({"direction":"unresolved","scope":{"directory":"","recursive":true}})
```

默认用全库可见文件名清单核对目标，只读来源范围内的 Markdown 正文，
不会把指向其他目录的有效链接报为缺失。`unresolved` 按正规化目标分组，
每组含 `count` 和来源 `sources`，可定位文件、行、列和嵌入标记。
`total` 是缺失链接的出现次数。重名、目标清单范围外和不支持的链接只计入
`uncertain` 的分类数量，受限视图无法确认的短名保留为未知。
这一方向只核对文件，标题和块是否存在仍需另查。显示别名不改变目标，
frontmatter 别名不参与文件名解析，代码示例等排除区域不参与检查。
可用 `resolutionScope` 缩小目标文件名清单，预算和覆盖详见[引用契约](docs/reference-query.md#unresolved-wikilink-files)。

`link` 与 `path` 二选一。相对链接 `[[./B]]` 和同篇链接 `[[#Decision]]` 需要显式的
`sourcePath`。链接入口支持显示名、标题层级和块，不与 `target` 或行号参数混用。
短文件名需要完整的可见文件名清单，重名、清单不完整或锚点失败都会报错。
只有返回目标全文才登记最终路径和版本，提取链接和局部读取不登记。

stdio 已启用链接读取、正向查询和失效检查。嵌入式宿主在现有安全读取器上接入
`readLink`，并在 `referenceQuery` 旁独立接入 `outgoingQuery` 和 `unresolvedQuery`。
两种显示方式共用相同接线，工具数量仍为 15 个，详见[宿主接线示例](README.md#link-aware-hosts)。

## 快速开始

需要 **Node.js 22+**。CI 当前验证 Linux + Node 22 / 24。

```sh
git clone https://github.com/zoeynine/obsidian-server-mcp.git
cd obsidian-server-mcp
npm ci
npm run build
```

准备一个 Vault，例如：

```sh
mkdir -p ./example-vault
printf '# Hello\n' > ./example-vault/Hello.md
OBSIDIAN_VAULT_ROOT="$PWD/example-vault" node ./dist/stdio-main.js
```

实际使用时，让 MCP client 直接启动构建后的 stdio entry，并把 Vault 根目录作为环境变量传入：

```json
{
  "mcpServers": {
    "obsidian-server": {
      "command": "node",
      "args": ["/absolute/path/obsidian-server-mcp/dist/stdio-main.js"],
      "env": {
        "OBSIDIAN_VAULT_ROOT": "/absolute/path/to/your-vault"
      }
    }
  }
}
```

连接后应能发现 **15 个工具**。第一次使用可以从：

```text
obsidian_help({"topic":"read"})
vault_list({"path":""})
vault_read({"path":"Hello.md"})
```

开始。

## 自动核对和备份

日常直接读写即可。整篇覆盖、删改章节、按段落序号修改、移动和删除单文件前先阅读全文。移动要覆盖目标时，目标也要先读。每次写入成功都会清掉这条连接对相应文件的读取记录。搜索、目录、局部读取和回执不会刷新记录。多窗口共用一条连接时，最近一次全文读取可能来自另一个窗口。

整目录改名或移动也用 `vault_move`。先传 `{"path":"旧目录","destination":"新目录","directory":"preview"}`，检查文件数、大小、路径样例和链接影响。确认后保留两条路径，把 `directory` 改为 `"confirm"`，带回同一连接在十分钟内取得的 `confirmationToken`。不用逐篇读。目标父目录须已存在，目标本身必须不存在。目录内容变化后要重新预览。不会合并、覆盖或跨盘复制，默认保持链接原样。链接检查有范围和上限，请看 `linkImpact.coverage`。Linux 通过 `koffi` 调用系统原子改名接口。

移动文件或目录时可显式加 `updateLinks: true`，机械修复可靠的 `[[...]]` 与 `![[...]]` 路径。文件第一次返回 `PREVIEW`，第二次保留原参数并带 `confirmationToken`。目录两次都加 `updateLinks: true`，照旧使用 `directory: "preview"` 和 `"confirm"`。托管版移动单文件仍须先读全文。改链模式拒绝 `allowOverwrite: true` 和不完整扫描，确认时重做计划并核对哈希。别名、标题和块片段、其他正文保持原样，仍唯一且指向正确的短名不用改。Markdown 链接和不支持的语法保持原样。

`linkImpact` 预测可见范围内不改链时的影响。`linkUpdates.notes`、`links` 在预览中是计划数量，确认后是成功数量。`skipped` 是已解析、需要改写却无法安全或获准修改的双链数。确认回执的 `linkUpdates.failedNotes` 统计移动完成后写失败的笔记数。每篇修改前都核对版本并备份原文，整个操作不保证多文件一起成功。已移动后出现失败时不要重试移动，应核对当前位置和剩余链接。原有受保护路径始终不参与改链。宿主隔离和详细限制见[移动说明](docs/directory-moves.md)。

连续追加、唯一原文替换、按明确位置纯插入可以直接在当前文件上执行。原文需要精确且唯一命中。覆盖或删除会先保留旧内容，备份失败就停止操作。纯追加不留副本。启动时及之后每天清理超过 30 天的 MCP 备份，保留恰好 30 天的备份。详见[版本管理和离线恢复](docs/managed-versions.md)。

日常结果不显示版本号，工具列表也不展示版本参数。如需指定版本，查看 `obsidian_help({"topic":"versions"})`。高级调用可传 `includeVersion: true` 取得版本，写入可主动传 `ifMatch` 或 `ifMatchGuard`，两者不能同传。对依赖旧工具列表参数和回执的宿主，可设 `OBSIDIAN_VERSION_MODE=legacy` 使用当前程序的显式版本兼容模式。普通文件操作不生成或维护托管备份，显式改链仍会逐篇保存修改前的原文。

## 几个重要边界

- **PDF intentionally unsupported。** `vault_read_binary` 不负责 PDF 阅读或交付；请使用客户端自己的原生附件能力。
- stdio 核心本身不提供远程认证、同步或公网 transport；这些属于外部 deployment adapter。
- MCP 不伪造 Obsidian Desktop 的 link graph。需要引用关系时使用有界的 `reference_query`。
- 真正的读 / 写 / 删除权限由部署环境的 user / group / ACL / mount / container 权限决定。
- 发现冲突后重新阅读，核对需要保留的内容。服务不会盲目重试。
- 按行读取用 `vault_read({"path":"note.md","startLine":37})`，连续多行再加 `endLine`，含首尾两行。行号与搜索一致，从 1 起，计入文件头和空行。`result` 保留原始行间换行，省略所选末行的行尾换行。不能同时指定章节、块或属性。行号越界会报错，按行读取不计作全文读取。
- `vault_replace_text` 日常只需 `path`、`oldText`、`newText`。旧字符串必须非空且在整个文件中精确、区分大小写地唯一命中，重叠命中也计数。新字符串为空表示删除，相同则拒绝。可从全文 `content` 或按行读取的 `result` 原样截取旧文本。
- 没有精确命中时，若能定位一处疑似漏字、多字或错字，`error.details.difference` 给出行列号和 `provided`、`actual` 两段短对照。候选不唯一或把握不足时省略对照。失败不会修改文件，核对后再决定是否重试。
- 精确替换不经过 Markdown parser，但整文件 `vault_read` 仍会解析 frontmatter；它不构成坏 YAML 的恢复流程。两个替换字符串的 UTF-8 字节总量上限为 4 MiB，旧、新文件另受 store 文本预算约束；不做换行、BOM 或 Unicode 归一化，不提供范围、序号、全部替换、正则、模糊匹配或批处理选项。
- 写入、追加、patch 和精确替换的回执含 `beforeSizeBytes` 与写后 `sizeBytes`，用 `created` 区分原本缺失和空文件；精确替换再返回 `replacementCount: 1`。这些回执不保证结构或编辑意图正确，必要时仍应检查保存后的内容或 document map。

## 开发与贡献

代码、依赖、build 或 tests 发生变化时，通常运行：

```sh
npm run check
```

它会检查生成的 help、typecheck、测试并重新 build。更完整的贡献边界见 [CONTRIBUTING.md](CONTRIBUTING.md)。

本项目以 **MIT License** 发布，并明确保留对 [Obsidian Local REST API](https://github.com/coddingtonbear/obsidian-local-rest-api) 的来源说明与第三方许可文本；详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 协作贡献者与致谢

协作贡献者：**溯**、**行简（Codex）**、**小年（ChatGPT）**。

- **溯**参与 Linux / VPS 部署、远程链路与真实环境 qualification；
- **行简**参与核心实现、测试收敛与源码发布；
- **小年**参与产品边界、contract 打磨、跨客户端验收与公开文档整理。

谢谢一起把“让 headless Vault 能被 AI 稳定、可监督地读写”从一个很小的想法，一点点磨成了一套足够薄、边界足够清楚、也愿意公开给别人继续使用和改造的 MCP。ヾ(✿ﾟ▽ﾟ)ノ
