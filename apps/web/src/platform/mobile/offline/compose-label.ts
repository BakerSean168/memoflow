import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import { LabelService, PowerSyncLabelRepository } from '@memoflow/label/mobile';
import type { Clock } from '@memoflow/time';
import { createOfflineLabelClient } from './offline-label-client';

export function composeLabel(
  db: IElectronDatabase,
  clock: Pick<Clock, 'now'>,
  getIdentityId: () => string,
  requestSync: () => void,
) {
  let disposed = false;
  const identity = () => (disposed ? '' : getIdentityId());
  const repository = new PowerSyncLabelRepository(db);
  const service = new LabelService(repository, { clock });
  const client = createOfflineLabelClient(service, identity, requestSync);

  return {
    client,
    service,
    dispose() {
      disposed = true;
    },
  };
}
