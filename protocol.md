# 采集和计划格式

LSC1 的所有多字节字段为小端。头长 40 字节，顺序为标记 LSC1、u16 版本 1、u16 头长、20 字节 GNU 构建 ID、u32 名义频率 Hz、u32 记录数、u32 保留零位。最多 75000 条记录，每条固定 40 字节。

| 偏移 | 字段 |
| --- | --- |
| 0 | u32 原始采集序号，自 1 连续增长 |
| 4 | u8 采集来源，1 传感器，2 台架程序 |
| 5 | u8 类型，1 sync、2 request、3 level、4 drive、5 settle、6 finish、7 loss |
| 6 | u16 试验线，1 至 32 |
| 8 | u64 来源本地时钟，按来源严格递增 |
| 16 | u64 执行函数的 PIE 相对地址 |
| 24 | u32 周期号 |
| 28 | i32 载荷，水位单位 mm，结束 0 完成或 1 取消 |
| 32 | u64 实验时钟读数，单位 ns，仅用于 sync |

校时记录其余业务字段为零。loss 为采集方声明的损失时点，载荷是正的丢失条数，线别和周期为零。不能校正的 loss 会保守影响所有候选周期。执行反馈需有 PIE 相对地址，其他记录该地址为零。文本采集为八列，用一个空格分开，依次为来源编号、类型名、线别、周期、本地时钟、相对地址、载荷和实验时钟。各数值以十进制写入，保留原记录顺序。

计划 JSON 版本为 1。用 campaign 标识试验，tickHz 给出频率，maxDriftPpm 和 maxAnchorSpanNs 约束校时，maxPhaseDeltaNs 和 maxLevelDeltaMm 给出两次运行的比较容差。纳秒预算用非负十进制字符串。cycles 中每项包括 lane、cycle、setpointMm 和方向 rise 或 fall。feedback 对应 drive、settle、finish，列出合法的执行符号名。envelope 规定各次绝对验收范围，driveNs、settleNs、finishNs 自请求起计，sampleGapNs 是整个周期允许的最大水位采样间隔，settleErrorMm 是稳定时采样相对目标的绝对误差上限。

可选字段 clockErrorNs 为非负十进制纳秒文本，缺省或为 "0" 时表示校时读数精确，沿用既有中心时点判定，旧档案与旧计划不受影响。当台架校时器只能给出误差上界时，用它声明每个采集源时钟（sensor、firmware）校时读数的绝对误差上界 E：同一源的全部观测共享同一校时偏差，两两次序中公共偏移相消，不把同一时钟的关联观测拆成彼此独立的抖动；跨源观测（传感器水位/请求与台架程序阶段反馈）的相对时刻按 E_sensor + E_firmware 作最坏组合。

比较按计划登记的线别和周期配对。在同一报告中，比较先查执行阶段，再基于稳定阶段之前的最近一个水位样本核对读数。证据不足与样本不达标分别表示。某一线处于不可判断的状态时，其他完整周期的结论仍会保留。

## 校时误差范围内的判定

- 每次对齐仍给出中心时刻 atNs，并在观测上附带 uncertaintyNs 与绝对区间 loNs/hiNs；窗口中的相对区间按上述同源/异源相关性合成。
- “稳定前最近水位样本”不再只取中心时刻的最后一个：枚举 settle 与各水位读数在全部合理偏差解释下可能选出的样本集合（decision.cycles[].timing.sampleSelection.candidateSeqs）。请求到 drive/settle/finish 的延迟同时给出 bestCaseNs/worstCaseNs。
- 只有当所有合理先后解释都给出相同的首处分歧时，周期才判 equivalent 或 different 并定位 firstDifference；若候选读数集合或阶段顺序在不同解释下会改变结果，周期判 inconclusive，comparison 对应行 state 为 ambiguous，并在 cycles[].ambiguities（及 decision.ambiguities、summary 的 lanes[].timingAmbiguities）中列出无法排除的阶段、原因（level-order-ambiguous、milestone-order-ambiguous）与全部相关观测的 side/seq/type。
- 阶段时差容差的行状态仍以投影中心延迟计算以保持与精确档案一致；行上的 delayRangeNs、deltaRangeNs、toleranceUnderError 给出误差下的稳健性佐证。
- 绝对信封独立核对且按最坏误差保守判定：阶段延迟的 worstCaseNs 仍不超过期限才是 within；bestCaseNs 已超过期限为 outside；区间跨期限为 uncertain，周期状态归为 insufficient-evidence。稳定水位验收对全部候选读数核对，候选间合格性不一致时 settle.state 为 ambiguous，同样不得判通过。采样间隔缺口按最坏间隔登记，跨预算的可能缺口计入证据不足。
