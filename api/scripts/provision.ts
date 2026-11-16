import { CosmosClient } from '@azure/cosmos';
import { CONTAINER_SPECS } from '../src/infra/cosmos.js';

const endpoint = process.env.COSMOS_ENDPOINT;
const key = process.env.COSMOS_KEY;
if (!endpoint || !key) {
  console.error('Set COSMOS_ENDPOINT and COSMOS_KEY before running provision.');
  process.exit(1);
}

const client = new CosmosClient({ endpoint, key });

const { database } = await client.databases.createIfNotExists({ id: 'badminton' });
console.log(`database ready: ${database.id}`);

for (const spec of CONTAINER_SPECS) {
  const { container } = await database.containers.createIfNotExists({
    id: spec.id,
    partitionKey: { paths: [spec.partitionKey] },
    ...('defaultTtl' in spec ? { defaultTtl: spec.defaultTtl } : {}),
  });
  console.log(`container ready: ${container.id}`);
}
