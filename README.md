# 场馆翻台与入场服务

这是一套同一场馆内协调展会、演出和赛事的服务端程序。排期考虑布展、开放和撤展三个时段，以及不同区域共用的人员、电力和卸货口。临近换场时，运营人员可以看到下一场为什么还不能入场、哪辆车还未离场、哪些检测尚未完成。

## 运行

使用 Node.js 22.13 或更新的 22.x 版本，服务使用 Node 自带的 SQLite。开发依赖由锁文件锁定。运行环境预装依赖后使用 npm run build 编译，npm test 执行测试，npm run acceptance 启动一个临时服务并走完交接和恢复场景。

无参数 npm start 会在本机环回地址启动一个合成场馆，使用内存数据库。演示不会创建正式数据，也不会输出操作员令牌。

启动正式入口时，提供站点配置和数据库文件。用 VENUE_OPERATORS_FILE 指定仓库之外的操作员 JSON 文件。文件结构为 operators 数组，每项包含 id、role、token。token 应是独立生成的、至少 24 个字符的随机令牌。操作角色可取 organizer、logistics、facilities、electrical、inspector、gate。测试与示例会在运行时为合成账户生成临时令牌。

运行 npm start -- SITE_JSON DATABASE_FILE。默认监听 127.0.0.1:8080，HOST 和 PORT 可在部署环境配置。把服务暴露给远程客户端时，在部署层配置 TLS。修改站点拓扑需要新数据库或单独的数据迁移，已有数据库会校验站点配置指纹。

站点配置包含 zones、docks、crewPools、powerBuses。后三项的元素为 id 和 capacity。每个 zone 提供 id、name、kind、personLimit、dock、crewPool、powerBus，最后三项引用相应资源的 id。kind 取 hall、outdoor 或 court。

## 接口

所有写入走 POST /v1/commands。请求包含 commandId、type、data 和可选的 expectedVersion。写命令与运营查询携带 Authorization 请求头，格式为 Bearer 和该操作员的令牌。时间采用整数 UTC 分钟。工作时段使用左闭右开区间，操作时间由服务时钟给出。

- 排期使用 schedule、revise、cancel、close-zone。修改活动时须带活动修订号。成功改期会迁移尚未核销的票、撤下旧车辆预约，并形成新版通知。
- 物流使用 dock-reserve、dock-withdraw、dock-arrive、dock-depart 和 dock-expire。到达必须校验车辆和预约。预约时间过了仍未离场的车辆继续占用卸货位。
- 交场使用 handoff-start、handoff-sign、handoff-block、handoff-resolve、handoff-release。清运签收后可签保洁与断电，验收需看到两者的凭据。新发现的障碍会撤掉验收签收。清场时仍有登记车辆或未退出观众会拦住放行。
- 接场使用 fitout-start、fitout-measure 和 fitout-accept。用电、布置和通道测量按职责登记。同类结果以最新记录为准，历史结果保留。设施交场和入场前检测由不同人员负责。
- 入场使用 ticket-issue、ticket-void、gate-open、gate-close、gate-hold、gate-lift、gate-scan、gate-exit。放行需要有效排期、接场验收、上场交场和开放时段。临时暂停只拦入场，离场仍可登记。
- 转场使用 relocation-plan、relocation-accept、relocation-decline、relocation-finalize、relocation-fitout-start、relocation-fitout-measure、relocation-fitout-accept、relocation-open、relocation-gate-close、relocation-scan、relocation-source-exit、relocation-close。转场是独立账本记录，不改动活动的场地字段。计划阶段即在替代场区建立事务性场区承诺，候选期内其他人排期或封区与之重叠都会被拒。确认按人数原子占用室内安全余量：接受才占余量，拒绝与逾期未确认（finalize 后标记 expired）不占余量；并发确认由单写事务串行，已承诺的替代席位不会被静默收回（持替代席位的票也不能再作废）。已在原场内或入内后离场的票接受时标记 requiresExit，须先在原闸机登记离场，替代闸机才放行；从未进入原场的票可直接接受。转场开启后原场闸机停止入场（返回 RELOCATED），离场通路始终保留，且原闸机不会因持有替代票而重新放行。室内场区走自己的接场验收（fitout），未验收时替代闸机拒绝入场。运营查询 GET /v1/relocations/:id 汇总余量账并把每条替代席位与原票及其入离记录关联回查。
- 公开查询 GET /v1/public/schedule 与 GET /v1/public/notices 提供活动和变更动态。转场期间 /v1/public/schedule 的活动状态显示 relocated，并在 relocations 数组给出替代安排的可选窗口、确认截止时间和聚合席位账（已承诺、剩余、尚待离场人数），不含票号或个人行程；relocation-open、relocation-finalized、relocation-closed 公告同样只描述场次级时段与场区。运营查询 GET /v1/operations、/v1/events/:id、/v1/zones/:id、/v1/docks/:id、/v1/gates/:id 显示当前操作所需资料。/v1/inbox 展示角色待办，notice-acknowledge 确认可见回执。/v1/audit 按事务版本读审计明细。

同一个 commandId 和相同业务内容在重启后重发，返回第一次的结果。换人或改参数须使用新编号。修改前可用 expectedVersion 校验自己读到的整体版本。动作执行、审计和通知一起提交。业务校验失败时不会留下部分修改。审计分页以事务为单位，单页不会截断同一事务的事件。

