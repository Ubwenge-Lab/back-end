import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';

const logger = new Logger('PrismaReadReplicaRouter');

// Operations that only read data — safe to serve from a replica that may
// lag the primary by a few hundred milliseconds to a couple seconds.
const REPLICA_READ_OPERATIONS = new Set([
  'findUnique',
  'findUniqueOrThrow',
  'findFirst',
  'findFirstOrThrow',
  'findMany',
  'count',
  'aggregate',
  'groupBy',
]);

/**
 * Models that may be served from a replica. DENY BY DEFAULT: a lagging replica
 * returns stale rows (and a null for a just-created row) without throwing, so
 * anything on an auth, payment, order, prescription or idempotency path MUST
 * stay on the primary (PrincipalValidator's isActive/tokenVersion read, the
 * payment txRef lookup, refill counters, ...). Only stale-tolerant reporting
 * reads belong here.
 *
 * Do not use these models inside a `$transaction([ ... ])` array: routed reads
 * are real promises, not Prisma's lazy batch promises.
 */
export const DEFAULT_REPLICA_MODELS = ['auditLog', 'disposalLog'] as const;

export function parseReplicaModels(raw?: string): Set<string> {
  const list = raw
    ? raw.split(',').map((m) => m.trim()).filter(Boolean)
    : [...DEFAULT_REPLICA_MODELS];
  return new Set(list.map((m) => m.charAt(0).toLowerCase() + m.slice(1)));
}

// Prisma model delegate property names (e.g. `prisma.patient`) are always
// the camelCase form of the PascalCase model name in `Prisma.ModelName`.
const MODEL_DELEGATE_NAMES = new Set(
  Object.keys(Prisma.ModelName).map(
    (name) => name.charAt(0).toLowerCase() + name.slice(1),
  ),
);

/**
 * Wraps a model delegate (e.g. `primaryClient.patient`) so that read
 * operations try the replica delegate first and fall back to the primary
 * delegate if the replica call throws (connection refused, replica down for
 * failover testing, etc). Write operations always go straight to primary.
 */
function routeModelDelegate(
  modelName: string,
  primaryDelegate: any,
  replicaDelegate: any,
) {
  return new Proxy(primaryDelegate, {
    get(target, prop, receiver) {
      if (
        typeof prop === 'string' &&
        REPLICA_READ_OPERATIONS.has(prop) &&
        typeof replicaDelegate[prop] === 'function'
      ) {
        return async (...args: unknown[]) => {
          try {
            return await replicaDelegate[prop](...args);
          } catch (err) {
            // Never log err.message: Prisma errors embed query arguments (PII).
            logger.warn(
              `Replica read failed for ${modelName}.${prop} (${(err as { code?: string }).code ?? (err as Error).name}) - falling back to primary`,
            );
            return target[prop](...args);
          }
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

/**
 * Wraps a fully-extended primary Prisma client so that model read
 * operations are routed to `replicaClient` (with automatic fallback to
 * primary on replica failure), while everything else — writes,
 * `$transaction`, raw queries, and non-model members — passes straight
 * through to the primary client untouched.
 */
export function createReadReplicaRouter<T extends object>(
  primaryClient: T,
  replicaClient: T,
  replicaModels: Set<string> = parseReplicaModels(process.env.READ_REPLICA_MODELS),
): T {
  return new Proxy(primaryClient, {
    get(target, prop, receiver) {
      if (
        typeof prop === 'string' &&
        MODEL_DELEGATE_NAMES.has(prop) &&
        replicaModels.has(prop)
      ) {
        const primaryDelegate = Reflect.get(target, prop, receiver);
        const replicaDelegate = (replicaClient as any)[prop];
        if (primaryDelegate && replicaDelegate) {
          return routeModelDelegate(prop, primaryDelegate, replicaDelegate);
        }
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}
