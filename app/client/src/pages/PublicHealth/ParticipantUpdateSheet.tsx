import { useRef, useState } from 'react';
import { Button, Modal, ModalActions } from '../../components/Ui';
import { apiClient } from '../../lib/api';
import { todayIsoDate } from '../../lib/date';
import { parseCsv } from '../../lib/csv';
import { readUpdateSheet, updateSheetCsv } from '../../features/public-health/updateSheet';
import type { UpdateSheetRow } from '../../features/public-health/updateSheet';
import type { DepartmentProfile, PublicHealthParticipant } from '../../features/public-health/types';

export interface BulkUpdateResult {
  updated: number;
  unchanged: number;
}

/**
 * Updates existing participants from a spreadsheet: download the sheet for
 * the participants chosen on the list, fill it in, upload it, check the
 * changes, apply.
 */
export function ParticipantUpdateSheet({ participants, shown, onUpdated, onClose }: {
  /** Everyone, to match rows against. */
  participants: PublicHealthParticipant[];
  /** The participants chosen on the list, for the download. */
  shown: PublicHealthParticipant[];
  onUpdated: (result: BulkUpdateResult) => void;
  onClose: () => void;
}) {
  const [rows, setRows] = useState<UpdateSheetRow[]>([]);
  const [fileName, setFileName] = useState('');
  const [busy, setBusy] = useState<'reading' | 'saving' | null>(null);
  const [error, setError] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);

  const download = () => {
    const url = URL.createObjectURL(new Blob([updateSheetCsv(shown)], { type: 'text/csv;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `fit-for-duty-update-${todayIsoDate()}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const read = async (file: File) => {
    setRows([]);
    setFileName('');
    setError('');
    if (!/\.(xlsx|csv)$/i.test(file.name) || file.size > 5 * 1024 * 1024) {
      setError('Choose an .xlsx or .csv file up to 5 MB.');
      return;
    }
    setBusy('reading');
    try {
      const departments = await apiClient.get<DepartmentProfile[]>('/department-profiles/active');
      let sheets;
      if (/\.csv$/i.test(file.name)) {
        sheets = [parseCsv(await file.text())];
      } else {
        const { default: readWorkbook } = await import('read-excel-file/browser');
        const workbook = await readWorkbook(file).catch(() => { throw new Error('This file could not be read as an Excel workbook.'); });
        sheets = workbook.map(({ data }) => data);
      }
      setRows(readUpdateSheet(sheets, participants, departments || [], todayIsoDate()));
      setFileName(file.name);
    } catch (err) {
      setError((err as Error).message || 'The file could not be read.');
    } finally {
      setBusy(null);
    }
  };

  const ready = rows.filter((row) => row.participant && row.changes.length && !row.errors.length);
  const problems = rows.filter((row) => row.errors.length);
  const unchanged = rows.length - ready.length - problems.length;
  const listed = rows.filter((row) => row.errors.length || row.changes.length);

  const save = async () => {
    setError('');
    setBusy('saving');
    try {
      onUpdated(await apiClient.post<BulkUpdateResult>('/public-health/participants/bulk-update', {
        updates: ready.map((row) => ({
          row: row.row,
          id: row.participant!.id,
          ...Object.fromEntries(row.changes.map((change) => [change.field, change.value])),
        })),
      }));
    } catch (err) {
      setError((err as Error).message || 'The participants could not be updated.');
    } finally {
      setBusy(null);
    }
  };

  return (
    <Modal title="Update in a spreadsheet" size="2xl" onClose={onClose} closeDisabled={busy === 'saving'} footer={
      <ModalActions>
        <Button variant="secondary" onClick={onClose} disabled={busy === 'saving'}>Cancel</Button>
        <Button onClick={() => void save()} loading={busy === 'saving'} disabled={Boolean(busy) || !ready.length}>
          {ready.length === 1 ? 'Update 1 participant' : `Update ${ready.length} participants`}
        </Button>
      </ModalActions>
    }>
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" onClick={download} disabled={!shown.length || Boolean(busy)}>
            Download sheet ({shown.length})
          </Button>
          <Button variant="secondary" onClick={() => fileInput.current?.click()} disabled={Boolean(busy)}>
            {fileName ? 'Change file' : 'Upload sheet'}
          </Button>
          <input ref={fileInput} type="file" className="hidden"
            accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (file) void read(file);
            }} />
        </div>
        {!rows.length && !error && busy !== 'reading' && (
          <p className="text-sm text-gray-600">Blank cells leave values as they are.</p>
        )}
        {busy === 'reading' && <p className="text-sm text-gray-600" role="status">Reading file…</p>}
        {error && <p role="alert" className="rounded-lg bg-rose-50 p-3 text-sm text-rose-700">{error}</p>}
        {rows.length > 0 && (
          <>
            <p className="break-words text-sm font-semibold text-gray-900">
              {fileName} · {ready.length} to update · {unchanged} unchanged{problems.length ? ` · ${problems.length} with problems` : ''}
            </p>
            {listed.length > 0 && (
              <ul className="divide-y divide-gray-200 rounded-lg border border-gray-200">
                {listed.map((row) => (
                  <li key={row.row} className="space-y-1 p-3 text-sm">
                    <p className="break-words font-semibold text-gray-900">
                      {row.participant ? <><span className="font-mono">{row.participant.participant_code}</span> {row.participant.full_name}</> : row.id || 'No ID'}
                      <span className="font-normal text-gray-600"> · Row {row.row}</span>
                    </p>
                    {row.changes.map((change) => (
                      <p key={change.field} className={`break-words ${row.errors.length ? 'text-gray-500' : 'text-gray-700'}`}>
                        {change.label}: {change.from || '—'} → <span className="font-semibold">{change.to}</span>
                      </p>
                    ))}
                    {row.errors.map((message) => <p key={message} className="font-semibold text-rose-700">{message}</p>)}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
