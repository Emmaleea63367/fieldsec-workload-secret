# 季节岗位撤场后的作业凭据分离与轮替

这里保存本机演练用的合成观测。标识、内容和回执只对应本地样本。

## 资料与字段

`fixtures/observations.json` 保存各来源的观测、目录或回执。演练中的时钟与机器墙钟无关。条目未给时间时属于输入的起始状态。不同来源给出的回执只描述各自看到的事实。

jobs 给作业、归属和明确需要的合作端能力。keys 给标识、允许能力、实际状态。capacity 指供应商允许同时有效的凭据数。instances 给作业实例、凭据及提交态。events 来自活动管理、供应商、作业端，accept 确认指定凭据对某能力是否可用，rollback 只给应用侧恢复信号。
有配额的 active 密钥以合作端真实情况为准。issue 只表示签发状态，accept 是对具体目标能力的验证，撤回确认只归其凭据。

partner-result 属于已经提交的实例，末三项分别是作业实例、当时使用的凭据和合作端业务状态。它与密钥撤回来自不同记录，迟到时仍描述当时的尝试。

## 本地读取

使用 Node.js 22.23.4，依赖 Node.js 自带模块。

```sh
npm ci --offline --ignore-scripts
npm test
npm run inspect
npm run switch -- --summary
```

资料查看命令输出各顶层资料项的记录数量。其可选参数是另一个 JSON 观测文件的路径。测试检查合成样本的关系与读取；资料查看不向真实设备或存储提交处置操作。

## 凭据切换工具

`npm run switch` 读取本地合成观测，按事件序号解释凭据轮替、名额占用、撤回、

未确认调用和每条实例尝试；输出只有标识、能力、范围和状态，不含秘密值，也不向任何

合作端提交操作。

```sh
npm run switch -- [观测文件] [--json | --summary | --mermaid]
```

报告回答以下问题：

- **谁在用什么凭据**：`jobs` 列出每条作业的归属、能力、常驻与否、分到的凭据和依据；
  `attempts` 给每条实例当时使用的凭据（`credentialAtAttempt`）及合作端回执解释。
- **名额与轮替**：`capacity.audit` 逐条记录签发、名额拒绝、撤回请求和撤回确认；
  只有撤回确认才释放名额，`revoking` 仍占名额。
- **切换是否成立**：凭据须被目标能力实际以 `confirmed` 接受（`acceptedFor`）才可用于
  分派；`issued-unverified` 只表示签发，不能兜底。撤回后的接受不进入切换判断。
- **排队作业**：换季后按当前范围重新取凭（`resendPolicy: assign-current-scope`）；
  无可用凭据时作业标记为暂停。
- **暂停与可补发**：`resume === 'blocked-by-scope'` 表示用途已禁止，只能留交接证据；
  `resendPolicy: prohibited` 表示合作端已接收、禁止补发；`requires-reconciliation`
  表示未确认，须先核对。
- **晚到回执**：按当时使用的凭据解释，`stale-success` 不计入新成功，也不改记到撤场岗位。
- **恢复常驻作业**：`resume === 'resident-continue-on-current-credential'` 表示可在当前
  有效授权内继续未结束的常驻作业。
- **被关闭凭据波及**：`preempted` 与 `revocation.displacedWork` 记录因撤回确认而被抢占的
  在途或常驻实例。
- **管理员核对**：`counts` 汇总可分派作业、被接受凭据、未确认尝试和待确认撤回的数量；
  `warnings` 报告未登记引用、晚到回执错配等资料问题。

`--mermaid` 输出状态流转示意图；`--json` 为默认的完整报告。
