import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";

/**
 * Existing contract suites sign users up directly through Better Auth.
 * v12 defaults the instance to invite_only, so those harnesses explicitly
 * opt into the example.com domain allow-list without weakening assertions.
 */
export async function enableExampleDomainSignups(
  db: KyselyBackedDatabaseClient,
): Promise<void> {
  await db.uow.run((repos) =>
    repos.instanceSettings.update({
      signupMode: "allowed_domains",
      allowedDomains: ["example.com"],
      updatedAt: new Date().toISOString(),
    }),
  );
}

/**
 * Inserts a user using only columns present before v12. Upgrade fixtures seed
 * pre-v12 schemas, so the current v12-aware repository insert cannot be used.
 */
export async function insertLegacyUser(
  db: KyselyBackedDatabaseClient,
  input: {
    id: string;
    email: string;
    displayName: string;
    createdAt: string;
  },
): Promise<void> {
  await db.kysely
    .insertInto("users")
    .values({
      id: input.id,
      email: input.email.toLowerCase(),
      display_name: input.displayName,
      created_at: input.createdAt,
      updated_at: input.createdAt,
    } as never)
    .execute();
}
