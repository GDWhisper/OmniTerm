-- ACP turn 首字延迟 TTFT（见 docs/dev/plans/archive/2026-08-30-acp-work-time.md E28）
-- 口径：begin_turn（prompt 派发）→ 首个非空正文/思考文本 chunk 到达，扣除期间审批等待
-- （在工作坐标上度量，与 work_ms 同坐标系）；由后端 turn 累积器结算，随 prompt_done
-- 下发并落 chat_messages.ttft_ms，供刷新后常驻显示。
--
-- 可空：NULL = 不可追溯（迁移前的历史行）或本 turn 无任何非空文本输出（纯工具/空 turn），
-- 与 0（首帧即刻到达）语义不同，前端对 NULL 不渲染。
ALTER TABLE chat_messages ADD COLUMN ttft_ms INTEGER;
