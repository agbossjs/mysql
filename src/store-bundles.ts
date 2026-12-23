import { MySqlA2ADirectMessageRepository } from "./stores/mysql-a2a-direct-message.repository.js";
import { MySqlA2ATaskRepository } from "./stores/mysql-a2a-task.repository.js";
import { MySqlCheckpointSaver } from "./stores/mysql-checkpoint-saver.js";
import { MySqlChildExecutionQueueRepository } from "./stores/mysql-child-execution-queue.repository.js";
import { MySqlCostLedgerRepository } from "./stores/mysql-cost-ledger.repository.js";
import { MySqlExecutionAuditLogRepository } from "./stores/mysql-execution-audit-log.repository.js";
import { MySqlExecutionHistoryRepository } from "./stores/mysql-execution-history.repository.js";
import { MySqlExecutionLeaseRepository } from "./stores/mysql-execution-lease.repository.js";
import { MySqlExecutionRecordRepository } from "./stores/mysql-execution-record.repository.js";
import { MySqlExecutionStreamRepository } from "./stores/mysql-execution-stream.repository.js";
import { MySqlExecutionTreeRepository } from "./stores/mysql-execution-tree.repository.js";
import { MySqlFencedEffectRepository } from "./stores/mysql-fenced-effect.repository.js";
import { MySqlMeshRequestRepository } from "./stores/mysql-mesh-request.repository.js";
import { MySqlOutboundCallRepository } from "./stores/mysql-outbound-call.repository.js";
import { MySqlPausedExecutionRepository } from "./stores/mysql-paused-execution.repository.js";
import { MySqlRootExecutionQueueRepository } from "./stores/mysql-root-execution-queue.repository.js";
import { MySqlRateLimitRepository } from "./stores/mysql-rate-limit.repository.js";

/**
 * The MySQL stores that keep durable rows and need no lease check of their own: every store of the
 * package but the coordination ones (leases, the child queue, rate limits) and the two that check
 * the lease in their own transaction (fenced effects, outbound calls).
 */
export const MYSQL_DURABLE_STORES = [
  MySqlExecutionTreeRepository,
  MySqlRootExecutionQueueRepository,
  MySqlExecutionStreamRepository,
  MySqlExecutionRecordRepository,
  MySqlPausedExecutionRepository,
  MySqlCheckpointSaver,
  MySqlExecutionAuditLogRepository,
  MySqlCostLedgerRepository,
  MySqlExecutionHistoryRepository,
  MySqlMeshRequestRepository,
  MySqlA2ATaskRepository,
  MySqlA2ADirectMessageRepository,
] as const;

/** Every store of the package: a whole application on MySQL alone — `@Application({ providers: [...MYSQL_STORES] })`. */
export const MYSQL_STORES = [
  MySqlExecutionLeaseRepository,
  MySqlChildExecutionQueueRepository,
  MySqlRateLimitRepository,
  MySqlFencedEffectRepository,
  MySqlOutboundCallRepository,
  ...MYSQL_DURABLE_STORES,
] as const;
