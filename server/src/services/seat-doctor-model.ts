import { eq, like, sql } from "drizzle-orm";
import { activityLog, companies, instanceSettings, type Db } from "@paperclipai/db";
import { z } from "zod";
import { badRequest, conflict } from "../errors.js";
import { secretService } from "./secrets.js";

import { getSecretProvider } from "../secrets/provider-registry.js";

export type DoctorConnection = {
  endpoint: string;
  model: string;
  token?: string;
};
type Stored = {
  endpoint: string;
  model: string;
  material: Record<string, unknown> | null;
  revision: number;
};
const key = "seat-doctor";
const vault = getSecretProvider("local_encrypted");
export const modelInput = z
  .object({
    endpoint: z
      .string()
      .trim()
      .url()
      .max(2048)
      .refine((value) => {
        const url = URL.canParse(value) ? new URL(value) : undefined;
        return (
          !!url &&
          ["http:", "https:"].includes(url.protocol) &&
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash
        );
      }),
    model: z.string().trim().min(1).max(200),
    apiKey: z.string().trim().max(8192).optional(),
    clearKey: z.boolean().optional(),
    revision: z.number().int().nonnegative(),
  })
  .strict();
async function readGlobal(db: Db) {
  const [row] = await db.select({ general: instanceSettings.general }).from(instanceSettings)
    .where(eq(instanceSettings.singletonKey, key));
  return row?.general as Stored | undefined;
}

async function lock(db: Db) {
  await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key},0))`);
}

// Import the sole legacy admin configuration once. Multiple legacy gateways
// require an explicit global choice, since they may have different credentials.
async function importLegacy(tx: Db) {
  const rows = await tx.select().from(instanceSettings)
    .where(like(instanceSettings.singletonKey, "seat-doctor:%")).limit(2);
  if (rows.length !== 1) return;
  const legacy = rows[0];
  const old = legacy.general as Omit<Stored,"material"> & {secretId: string | null};
  const owner = legacy.singletonKey.slice("seat-doctor:".length);
  const material = old.secretId ? (await vault.createSecret({
    value: await secretService(tx).resolveSecretValue(owner,old.secretId,"latest"),
  })).material : null;
  const value: Stored = { endpoint:old.endpoint, model:old.model, revision:old.revision, material };
  await tx.insert(instanceSettings).values({singletonKey:key,general:value});
  return value;
}

async function stored(db: Db) {
  const existing = await readGlobal(db);
  if (existing) return existing;
  return db.transaction(async transaction => {
    const tx = transaction as unknown as Db;
    await lock(tx);
    return (await readGlobal(tx)) ?? await importLegacy(tx);
  });
}
export function envConnection(): DoctorConnection {
  return {
    endpoint: process.env.PAPERCLIP_SEAT_DOCTOR_ENDPOINT ?? "",
    model: process.env.PAPERCLIP_SEAT_DOCTOR_MODEL ?? "",
    token: process.env.PAPERCLIP_SEAT_DOCTOR_API_KEY,
  };
}
export async function publicDoctorModel(db: Db) {
  const s = await stored(db);
  const env = envConnection();
  return s
    ? {
        endpoint: s.endpoint,
        model: s.model,
        hasKey: !!s.material,
        revision: s.revision,
      }
    : {
        endpoint: env.endpoint,
        model: env.model,
        hasKey: !!env.token,
        revision: 0,
      };
}
export async function doctorConnection(
  db: Db,
): Promise<DoctorConnection> {
  const s = await stored(db);
  if (!s) return envConnection();
  return {
    endpoint: s.endpoint,
    model: s.model,
    token: s.material
      ? await vault.resolveVersion({material:s.material, externalRef:null})
      : undefined,
  };
}
export async function saveDoctorModel(
  db: Db,
  input: z.infer<typeof modelInput>,
  userId: string,
) {
  return db.transaction(async (transaction) => {
    const tx = transaction as unknown as Db;
    await lock(tx);
    const old = (await readGlobal(tx)) ?? await importLegacy(tx);
    if ((old?.revision ?? 0) !== input.revision)
      throw conflict("模型配置已变化，请重新打开配置");
    if (input.apiKey && input.clearKey)
      throw badRequest("请填写新密钥或选择清除密钥");
    const env = envConnection();
    if (
      !input.apiKey &&
      !input.clearKey &&
      ((old?.material && old.endpoint !== input.endpoint) ||
        (!old && env.token))
    )
      throw badRequest("请为此地址重新填写密钥，或选择不使用密钥");
    let material = old?.material ?? null;
    if (input.apiKey) material = (await vault.createSecret({value:input.apiKey})).material;
    if (input.clearKey) material = null;
    const value: Stored = {
      endpoint: input.endpoint,
      model: input.model,
      material,
      revision: input.revision + 1,
    };
    await tx
      .insert(instanceSettings)
      .values({ singletonKey: key, general: value })
      .onConflictDoUpdate({
        target: instanceSettings.singletonKey,
        set: { general: value, updatedAt: new Date() },
      });
    const organizations = await tx.select({id:companies.id}).from(companies);
    if (organizations.length) await tx.insert(activityLog).values(organizations.map(({id}) => ({
        companyId:id,
        actorType: "user",
        actorId: userId,
        action: "dsp7.seat.doctor_model.saved",
        entityType: "instance_settings",
        entityId: key,
        details: { revision: value.revision },
      })));
    return {
      endpoint: value.endpoint,
      model: value.model,
      hasKey: !!material,
      revision: value.revision,
    };
  });
}
