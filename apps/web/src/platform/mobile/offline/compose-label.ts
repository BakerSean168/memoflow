import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import type { Clock } from '@memoflow/time';
import { createOfflineLabelClient } from './offline-label-client';

export async function composeLabel(
  db: IElectronDatabase,
  clock: Pick<Clock, 'now'>,
  getIdentityId: () => string,
  requestSync: () => void,
) {
  const [
    { LabelService, PowerSyncLabelRepository, normalizeLabelName, validateLabelName },
    { toLabelClientDTO },
  ] = await Promise.all([import('@memoflow/label/mobile'), import('@memoflow/label/client')]);
  let disposed = false;
  const identity = () => (disposed ? '' : getIdentityId());
  const repository = new PowerSyncLabelRepository(db);
  const service = new LabelService(repository, { clock });
  const client = createOfflineLabelClient(
    service,
    { normalizeLabelName, validateLabelName, toLabelClientDTO },
    identity,
    requestSync,
  );

  return {
    client,
    service,
    dispose() {
      disposed = true;
    },
  };
}
