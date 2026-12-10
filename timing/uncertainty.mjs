// 校时误差范围分析的入口别名。
// 规范实现位于 ./ordering.mjs，此处原样再导出，便于按功能模块路径引用。
export {
  rowErrorNs,
  pairUncertaintyNs,
  centerGapNs,
  robustOrder,
  latencySpan,
  classifyPhaseDelta,
  planLevelSelection,
  classifyLevelCandidates
} from './ordering.mjs';
