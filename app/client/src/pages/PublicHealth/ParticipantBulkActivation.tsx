import type { PublicHealthParticipant } from '../../features/public-health/types';
import { apiClient } from '../../lib/api';
import { ParticipantSelectionDialog } from './ParticipantSelectionDialog';

interface BulkActivationResult {
  activated: number;
  skipped: number;
}

export function ParticipantBulkActivation({ participants, onActivated, onClose }: {
  participants: PublicHealthParticipant[];
  onActivated: (result: BulkActivationResult) => void;
  onClose: () => void;
}) {
  return (
    <ParticipantSelectionDialog title="Bulk activate participants" description="Select the inactive participants to activate."
      searchLabel="Search inactive participants" actionLabel="Activate" allowSelectAll participants={participants} onClose={onClose}
      onSubmit={async (ids) => onActivated(await apiClient.post<BulkActivationResult>('/public-health/participants/bulk-activate', {
        participant_ids: ids,
      }))} />
  );
}
