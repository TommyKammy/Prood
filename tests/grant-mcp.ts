import type { UnitOfWork } from "@prood/application";

// Seed an isolated test database with the exact client registered by this fixture.
export async function grantTestClient(uow: UnitOfWork, clientId: string) {
  await uow.run(async repos => {
    await repos.instanceSettings.lockForUpdate?.();
    const { clients } = await repos.instanceSettings.mcpPolicy();
    await repos.instanceSettings.setMcpClients([...new Set([...clients, clientId])]);
  });
}
