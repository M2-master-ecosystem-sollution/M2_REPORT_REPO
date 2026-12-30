import {
  AlertCircle,
  Check,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  ListOrdered,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  ShieldAlert,
  TableProperties,
  Trash2,
  Undo2,
  Upload,
  X,
} from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import type { M2ApiClient } from '../../../shared/api/client.ts';
import {
  autoDetectSheetMapping,
  buildDefaultValidationRows,
  buildValidationHeaders,
  DEFAULT_VALIDATION_HEADERS,
  exportSheetRowsToCsv,
  NIGERIAN_BANKS,
  parseTextFileToEditableSheet,
  validateInteractiveSheetRows,
  type InteractiveValidationResult,
  type SheetMappingSelection,
} from '../../../shared/validation/nubanAndSheet.ts';
import { useBackHandler } from '../../lib/backNavigation.ts';
import { ErrorState, SuccessBanner } from '../StateViews.tsx';

const ISSUE_LABELS: Record<string, string> = {
  MISSING_SERIAL_NUMBER: 'Missing S/N',
  INVALID_SERIAL_NUMBER: 'Invalid S/N',
  DUPLICATE_SERIAL_NUMBER: 'Duplicate S/N',
  MISSING_ACCOUNT_NUMBER: 'Missing Account No.',
  INVALID_ACCOUNT_CHARACTERS: 'Non-Digit Account No.',
  INCOMPLETE_ACCOUNT_NUMBER: 'Incomplete Account No.',
  ACCOUNT_BANK_MISMATCH: 'Account / Bank Mismatch',
  MISSING_ACCOUNT_NAME: 'Missing Account Name',
  MISSING_BANK: 'Missing Bank',
  UNRECOGNIZED_BANK: 'Unrecognized Bank',
  BANK_NAME_CODE_MISMATCH: 'Bank Name / Code Mismatch',
  DUPLICATE_ACCOUNT_NUMBER: 'Duplicate Account No.',
  INVALID_EMAIL: 'Invalid Email',
  INVALID_PHONE: 'Invalid Phone',
};

const PAGE_SIZE = 50;
const MAX_COLUMNS = 50;
const MAX_ROWS = 1000;

interface SheetSnapshot {
  headers: string[];
  rows: Record<string, string>[];
  mapping: SheetMappingSelection;
  label: string;
}

function makeDefaultMapping(headers: readonly string[]): SheetMappingSelection {
  const detected = autoDetectSheetMapping(headers);
  return {
    serialNumberColumn: detected.serialNumberColumn || '',
    accountNumberColumn: detected.accountNumberColumn || '',
    accountNameColumn: detected.accountNameColumn || '',
    bankNameColumn: detected.bankNameColumn || '',
    bankCodeColumn: detected.bankCodeColumn || '',
  };
}

export function InteractiveSheetValidator({
  apiClient,
  canConfigureGrid = false,
  onSendXlsxToServerJob,
}: {
  apiClient: M2ApiClient;
  canConfigureGrid?: boolean;
  onSendXlsxToServerJob?: (file: File) => void;
}) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [sourceFile, setSourceFile] = useState<File | null>(null);
  const [fileName, setFileName] = useState<string>('');
  const [sheetNames, setSheetNames] = useState<string[]>([]);
  const [selectedSheetIndex, setSelectedSheetIndex] = useState(0);
  const [headers, setHeaders] = useState<string[]>([]);
  const [rows, setRows] = useState<Record<string, string>[]>([]);
  const [truncated, setTruncated] = useState(false);

  // Admin grid dimension controls (Team Admin / Super Admin)
  const [totalColumnsInput, setTotalColumnsInput] = useState('4');
  const [totalRowsInput, setTotalRowsInput] = useState('10');

  const [mapping, setMapping] = useState<SheetMappingSelection>({
    serialNumberColumn: '',
    accountNumberColumn: '',
    accountNameColumn: '',
    bankNameColumn: '',
    bankCodeColumn: '',
  });

  // Selection states for individual / multi column or row deletion
  const [selectedColumns, setSelectedColumns] = useState<string[]>([]);
  const [selectedRowIndices, setSelectedRowIndices] = useState<number[]>([]);
  const [renamingColumn, setRenamingColumn] = useState<string | null>(null);
  const [renamingValue, setRenamingValue] = useState('');
  const [undoSnapshot, setUndoSnapshot] = useState<SheetSnapshot | null>(null);

  const [validationEnabled, setValidationEnabled] = useState(false);
  const [rowFilter, setRowFilter] = useState<'ALL' | 'ISSUES' | 'VALID'>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [page, setPage] = useState(1);

  const [addingColumnName, setAddingColumnName] = useState<string | null>(null);
  const [loadingFile, setLoadingFile] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const lastFileHashRef = useRef<{ hash: string; fileName: string } | null>(null);

  const hasSheet = headers.length > 0;

  const clearSheet = () => {
    setSourceFile(null);
    setFileName('');
    setHeaders([]);
    setRows([]);
    setSheetNames([]);
    setSelectedColumns([]);
    setSelectedRowIndices([]);
    setRenamingColumn(null);
    setUndoSnapshot(null);
    setValidationEnabled(false);
    lastFileHashRef.current = null;
    setError(null);
    setNotice(null);
  };

  useBackHandler(Boolean(fileName || hasSheet), clearSheet);

  const saveUndo = (label: string) => {
    setUndoSnapshot({
      headers: [...headers],
      rows: rows.map((r) => ({ ...r })),
      mapping: { ...mapping },
      label,
    });
  };

  const handleUndo = () => {
    if (!undoSnapshot) return;
    setHeaders(undoSnapshot.headers);
    setRows(undoSnapshot.rows);
    setMapping(undoSnapshot.mapping);
    setTotalColumnsInput(String(undoSnapshot.headers.length));
    setTotalRowsInput(String(undoSnapshot.rows.length));
    setSelectedColumns([]);
    setSelectedRowIndices([]);
    setNotice(`Restored: ${undoSnapshot.label}.`);
    setUndoSnapshot(null);
  };

  const generateDefaultSheet = (colCountRaw: number, rowCountRaw: number) => {
    const colCount = Math.max(1, Math.min(MAX_COLUMNS, Math.floor(colCountRaw)));
    const rowCount = Math.max(1, Math.min(MAX_ROWS, Math.floor(rowCountRaw)));
    const nextHeaders = buildValidationHeaders(colCount);
    const nextRows = buildDefaultValidationRows(nextHeaders, rowCount, 'S/N');
    const nextMapping = makeDefaultMapping(nextHeaders);

    setSourceFile(null);
    setFileName('Validation Sheet');
    setSheetNames(['Validation Sheet']);
    setSelectedSheetIndex(0);
    setTruncated(false);
    setHeaders(nextHeaders);
    setRows(nextRows);
    setMapping(nextMapping);
    setTotalColumnsInput(String(colCount));
    setTotalRowsInput(String(rowCount));
    setSelectedColumns([]);
    setSelectedRowIndices([]);
    setValidationEnabled(false);
    setRowFilter('ALL');
    setSearchQuery('');
    setPage(1);
    setUndoSnapshot(null);
    setError(null);
    setNotice(
      `Generated validation form with ${colCount} column${colCount === 1 ? '' : 's'} and ${rowCount} row${rowCount === 1 ? '' : 's'} (Default: S/N, Name of Account, Bank Name, Account Number).`,
    );
  };

  const handleApplyTotalColumns = () => {
    const parsed = Number(totalColumnsInput);
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > MAX_COLUMNS) {
      setError(`Enter a total columns number between 1 and ${MAX_COLUMNS}.`);
      return;
    }
    const targetCount = Math.floor(parsed);
    setError(null);

    if (!hasSheet) {
      const targetRows = Math.max(1, Math.min(MAX_ROWS, Math.floor(Number(totalRowsInput) || 10)));
      generateDefaultSheet(targetCount, targetRows);
      return;
    }

    if (targetCount === headers.length) {
      setNotice(`Sheet already has ${targetCount} column${targetCount === 1 ? '' : 's'}.`);
      return;
    }

    saveUndo(`previous ${headers.length} column(s)`);
    let nextHeaders: string[];
    if (targetCount > headers.length) {
      nextHeaders = [...headers];
      for (let i = headers.length; i < targetCount; i += 1) {
        const defaultName = DEFAULT_VALIDATION_HEADERS[i];
        const candidate =
          defaultName && !nextHeaders.includes(defaultName)
            ? defaultName
            : `Column ${i + 1}`;
        nextHeaders.push(candidate);
      }
      setRows((prev) =>
        prev.map((row) => {
          const nextRow = { ...row };
          for (const h of nextHeaders) {
            if (!(h in nextRow)) nextRow[h] = '';
          }
          return nextRow;
        }),
      );
    } else {
      nextHeaders = headers.slice(0, targetCount);
      const keepSet = new Set(nextHeaders);
      setRows((prev) =>
        prev.map((row) => {
          const nextRow: Record<string, string> = {};
          for (const h of nextHeaders) nextRow[h] = row[h] ?? '';
          return nextRow;
        }),
      );
      setMapping((m) => ({
        serialNumberColumn: m.serialNumberColumn && keepSet.has(m.serialNumberColumn) ? m.serialNumberColumn : '',
        accountNumberColumn: keepSet.has(m.accountNumberColumn) ? m.accountNumberColumn : '',
        accountNameColumn: keepSet.has(m.accountNameColumn) ? m.accountNameColumn : '',
        bankNameColumn: keepSet.has(m.bankNameColumn) ? m.bankNameColumn : '',
        bankCodeColumn: keepSet.has(m.bankCodeColumn) ? m.bankCodeColumn : '',
      }));
      setSelectedColumns((prev) => prev.filter((c) => keepSet.has(c)));
    }

    setHeaders(nextHeaders);
    setTotalColumnsInput(String(targetCount));
    setNotice(`Total columns updated to ${targetCount}.`);
  };

  const handleApplyTotalRows = () => {
    const parsed = Number(totalRowsInput);
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > MAX_ROWS) {
      setError(`Enter a total rows number between 1 and ${MAX_ROWS}.`);
      return;
    }
    const targetCount = Math.floor(parsed);
    setError(null);

    if (!hasSheet) {
      const targetCols = Math.max(1, Math.min(MAX_COLUMNS, Math.floor(Number(totalColumnsInput) || 4)));
      generateDefaultSheet(targetCols, targetCount);
      return;
    }

    if (targetCount === rows.length) {
      setNotice(`Sheet already has ${targetCount} row${targetCount === 1 ? '' : 's'}.`);
      return;
    }

    saveUndo(`previous ${rows.length} row(s)`);
    const serialCol = mapping.serialNumberColumn || '';
    if (targetCount > rows.length) {
      const extraRows: Record<string, string>[] = [];
      for (let i = rows.length; i < targetCount; i += 1) {
        const blank: Record<string, string> = {};
        for (const h of headers) {
          blank[h] = serialCol && h === serialCol ? String(i + 1) : '';
        }
        extraRows.push(blank);
      }
      setRows((prev) => [...prev, ...extraRows]);
    } else {
      setRows((prev) => prev.slice(0, targetCount));
      setSelectedRowIndices((prev) => prev.filter((idx) => idx < targetCount));
    }

    setTotalRowsInput(String(targetCount));
    setPage(1);
    setNotice(`Total rows updated to ${targetCount}.`);
  };

  const handleResetDefaultHeaders = () => {
    if (!hasSheet) {
      generateDefaultSheet(4, Math.max(1, Math.min(MAX_ROWS, Number(totalRowsInput) || 10)));
      return;
    }
    saveUndo('headers before resetting to defaults');
    const nextCount = Math.max(4, headers.length);
    const oldHeaders = [...headers];
    const nextHeaders = buildValidationHeaders(nextCount);

    const nextRows = rows.map((row, idx) => {
      const nextRow: Record<string, string> = {};
      nextHeaders.forEach((h, colIdx) => {
        const oldKey = oldHeaders[colIdx];
        const prevVal = oldKey !== undefined ? row[oldKey] ?? '' : '';
        nextRow[h] = colIdx === 0 && !prevVal ? String(idx + 1) : prevVal;
      });
      return nextRow;
    });

    setHeaders(nextHeaders);
    setRows(nextRows);
    setMapping(makeDefaultMapping(nextHeaders));
    setTotalColumnsInput(String(nextHeaders.length));
    setSelectedColumns([]);
    setNotice(
      'Reset headers to default validation order: S/N, Name of Account, Bank Name, Account Number.',
    );
  };

  const loadFile = async (file: File, sheetIdx = 0) => {
    setError(null);
    setNotice(null);
    setLoadingFile(true);

    try {
      const buffer = await file.arrayBuffer();
      const digest = await crypto.subtle.digest('SHA-256', buffer);
      const fileHash = Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');

      // Allow switching worksheets inside the same open workbook, block duplicate fresh uploads
      const isSwitchingSheet =
        sourceFile === file && sheetIdx !== selectedSheetIndex;
      if (
        !isSwitchingSheet &&
        lastFileHashRef.current &&
        lastFileHashRef.current.hash === fileHash
      ) {
        setError(
          `Duplicate file upload blocked: "${lastFileHashRef.current.fileName}" with the exact same content is already open. Upload a different file or clear the sheet first.`,
        );
        return;
      }

      setValidationEnabled(false);
      setRowFilter('ALL');
      setSearchQuery('');
      setPage(1);
      setSelectedColumns([]);
      setSelectedRowIndices([]);
      setUndoSnapshot(null);

      const lower = file.name.toLowerCase();
      if (lower.endsWith('.xlsx')) {
        const res = await apiClient.uploadBinary<{
          fileName: string;
          headers: string[];
          rows: Record<string, string>[];
          sheetNames: string[];
          selectedSheetIndex: number;
          detectedMapping: SheetMappingSelection;
          truncated: boolean;
        }>(
          '/validation/parse-preview',
          buffer,
          {
            'X-File-Name': encodeURIComponent(file.name),
            'X-Sheet-Index': String(sheetIdx),
          },
          'POST',
        );
        setSourceFile(file);
        lastFileHashRef.current = { hash: fileHash, fileName: res.data.fileName };
        setFileName(res.data.fileName);
        setSheetNames(res.data.sheetNames);
        setSelectedSheetIndex(res.data.selectedSheetIndex);
        setHeaders(res.data.headers);
        setRows(res.data.rows);
        setTruncated(res.data.truncated);
        setTotalColumnsInput(String(res.data.headers.length));
        setTotalRowsInput(String(res.data.rows.length));
        const detected = autoDetectSheetMapping(res.data.headers);
        setMapping({
          serialNumberColumn:
            res.data.detectedMapping.serialNumberColumn || detected.serialNumberColumn || '',
          accountNumberColumn: res.data.detectedMapping.accountNumberColumn || '',
          accountNameColumn: res.data.detectedMapping.accountNameColumn || '',
          bankNameColumn: res.data.detectedMapping.bankNameColumn || '',
          bankCodeColumn: res.data.detectedMapping.bankCodeColumn || '',
        });
        setNotice(
          `Opened "${res.data.fileName}" (${res.data.rows.length} row${res.data.rows.length === 1 ? '' : 's'}, ${res.data.headers.length} column${res.data.headers.length === 1 ? '' : 's'}). Edit, select/delete columns or rows, then click Run Validation.`,
        );
      } else {
        if (lower.endsWith('.xls')) {
          throw new Error(
            'Legacy binary .xls cannot be opened directly in-browser. Save as .xlsx or .csv and upload again.',
          );
        }
        const text = new TextDecoder('utf-8').decode(buffer);
        const parsed = parseTextFileToEditableSheet(text, file.name);
        if (parsed.headers.length === 0) {
          throw new Error(
            'Could not detect columns in this file. Supported formats: .xlsx, .csv, .tsv, .json, .xml, .txt.',
          );
        }
        setSourceFile(file);
        lastFileHashRef.current = { hash: fileHash, fileName: file.name };
        setFileName(file.name);
        setSheetNames([file.name]);
        setSelectedSheetIndex(0);
        setHeaders(parsed.headers);
        setRows(parsed.rows);
        setTruncated(false);
        setTotalColumnsInput(String(parsed.headers.length));
        setTotalRowsInput(String(parsed.rows.length));
        setMapping(makeDefaultMapping(parsed.headers));
        setNotice(
          `Opened "${file.name}" (${parsed.rows.length} row${parsed.rows.length === 1 ? '' : 's'}, ${parsed.headers.length} column${parsed.headers.length === 1 ? '' : 's'}). Edit, select/delete columns or rows, then click Run Validation.`,
        );
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Unable to open uploaded file. Check the file format and try again.',
      );
    } finally {
      setLoadingFile(false);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  };

  const validation: InteractiveValidationResult | null = useMemo(() => {
    if (!validationEnabled || rows.length === 0) return null;
    return validateInteractiveSheetRows(rows, headers, mapping);
  }, [headers, mapping, rows, validationEnabled]);

  const handleRunValidation = () => {
    setError(null);
    if (rows.length === 0) {
      setError('Add at least one row before running validation.');
      return;
    }
    if (
      !mapping.serialNumberColumn &&
      !mapping.accountNameColumn &&
      !mapping.accountNumberColumn &&
      !mapping.bankNameColumn &&
      !mapping.bankCodeColumn
    ) {
      setError(
        'Select at least one column (S/N, Name of Account, Bank Name, or Account Number) before validating.',
      );
      return;
    }
    setValidationEnabled(true);
    setPage(1);
    const res = validateInteractiveSheetRows(rows, headers, mapping);
    if (res.totalIssues === 0) {
      setNotice(
        `Validation complete: all ${res.totalRows} row(s) match the required S/N, Name of Account, Bank Name, and Account Number checks.`,
      );
    } else {
      setNotice(null);
    }
  };

  const updateCell = (rowIndex: number, col: string, val: string) => {
    setRows((prev) => {
      const copy = [...prev];
      copy[rowIndex] = { ...copy[rowIndex], [col]: val };
      return copy;
    });
  };

  const handleAddRow = () => {
    const serialCol = mapping.serialNumberColumn || '';
    setRows((prev) => {
      const blank: Record<string, string> = {};
      headers.forEach((h) => {
        blank[h] = serialCol && h === serialCol ? String(prev.length + 1) : '';
      });
      const next = [...prev, blank];
      setTotalRowsInput(String(next.length));
      setPage(Math.max(1, Math.ceil(next.length / PAGE_SIZE)));
      return next;
    });
    setRowFilter('ALL');
  };

  const handleDeleteRow = (rowIndex: number) => {
    saveUndo(`deleted row ${rowIndex + 1}`);
    setRows((prev) => {
      const next = prev.filter((_, idx) => idx !== rowIndex);
      setTotalRowsInput(String(next.length));
      return next;
    });
    setSelectedRowIndices((prev) =>
      prev.filter((i) => i !== rowIndex).map((i) => (i > rowIndex ? i - 1 : i)),
    );
    setNotice(`Deleted row ${rowIndex + 1}.`);
  };

  const handleDeleteSelectedRows = () => {
    if (selectedRowIndices.length === 0) return;
    const toDelete = new Set(selectedRowIndices);
    const count = toDelete.size;
    saveUndo(`deleted ${count} selected row(s)`);
    setRows((prev) => {
      const next = prev.filter((_, idx) => !toDelete.has(idx));
      setTotalRowsInput(String(next.length));
      return next;
    });
    setSelectedRowIndices([]);
    setNotice(`Deleted ${count} selected row${count === 1 ? '' : 's'}.`);
  };

  const handleRenumberSerial = () => {
    const serialCol = mapping.serialNumberColumn || headers.find((h) => /^s\/n$/i.test(h.trim()));
    if (!serialCol) return;
    saveUndo('previous S/N numbering');
    setRows((prev) =>
      prev.map((row, idx) => ({
        ...row,
        [serialCol]: String(idx + 1),
      })),
    );
    setNotice(`Re-numbered "${serialCol}" sequentially (1 to ${rows.length}).`);
  };

  const deleteColumnsList = (colsToRemove: readonly string[]) => {
    if (colsToRemove.length === 0) return;
    if (headers.length - colsToRemove.length < 1) {
      setError('At least one column must remain in the validation sheet.');
      return;
    }
    const removeSet = new Set(colsToRemove);
    saveUndo(
      `deleted column${colsToRemove.length === 1 ? '' : 's'}: ${colsToRemove.join(', ')}`,
    );
    const nextHeaders = headers.filter((h) => !removeSet.has(h));
    setHeaders(nextHeaders);
    setRows((prev) =>
      prev.map((row) => {
        const nextRow: Record<string, string> = {};
        for (const h of nextHeaders) nextRow[h] = row[h] ?? '';
        return nextRow;
      }),
    );
    setMapping((m) => ({
      serialNumberColumn: m.serialNumberColumn && !removeSet.has(m.serialNumberColumn) ? m.serialNumberColumn : '',
      accountNumberColumn: !removeSet.has(m.accountNumberColumn) ? m.accountNumberColumn : '',
      accountNameColumn: !removeSet.has(m.accountNameColumn) ? m.accountNameColumn : '',
      bankNameColumn: !removeSet.has(m.bankNameColumn) ? m.bankNameColumn : '',
      bankCodeColumn: !removeSet.has(m.bankCodeColumn) ? m.bankCodeColumn : '',
    }));
    setSelectedColumns((prev) => prev.filter((c) => !removeSet.has(c)));
    setTotalColumnsInput(String(nextHeaders.length));
    setError(null);
    setNotice(
      `Deleted column${colsToRemove.length === 1 ? '' : 's'}: ${colsToRemove.join(', ')}.`,
    );
  };

  const toggleColumnSelection = (col: string) => {
    setSelectedColumns((prev) =>
      prev.includes(col) ? prev.filter((c) => c !== col) : [...prev, col],
    );
  };

  const toggleRowSelection = (rowIndex: number) => {
    setSelectedRowIndices((prev) =>
      prev.includes(rowIndex)
        ? prev.filter((i) => i !== rowIndex)
        : [...prev, rowIndex],
    );
  };

  const handleConfirmAddColumn = () => {
    const clean = (addingColumnName ?? '').trim();
    if (!clean) return;
    if (headers.includes(clean)) {
      setError(`Column "${clean}" already exists.`);
      return;
    }
    setError(null);
    saveUndo(`before adding column "${clean}"`);
    setHeaders((prev) => {
      const next = [...prev, clean];
      setTotalColumnsInput(String(next.length));
      return next;
    });
    setRows((prev) => prev.map((r) => ({ ...r, [clean]: '' })));
    setAddingColumnName(null);
  };

  const handleCommitRenameColumn = () => {
    if (!renamingColumn) return;
    const clean = renamingValue.trim();
    if (!clean || clean === renamingColumn) {
      setRenamingColumn(null);
      return;
    }
    if (headers.includes(clean)) {
      setError(`Column "${clean}" already exists.`);
      return;
    }
    saveUndo(`renamed column "${renamingColumn}"`);
    const oldName = renamingColumn;
    setHeaders((prev) => prev.map((h) => (h === oldName ? clean : h)));
    setRows((prev) =>
      prev.map((row) => {
        const nextRow: Record<string, string> = {};
        for (const h of headers) {
          nextRow[h === oldName ? clean : h] = row[h] ?? '';
        }
        return nextRow;
      }),
    );
    setMapping((m) => ({
      serialNumberColumn: m.serialNumberColumn === oldName ? clean : m.serialNumberColumn,
      accountNumberColumn: m.accountNumberColumn === oldName ? clean : m.accountNumberColumn,
      accountNameColumn: m.accountNameColumn === oldName ? clean : m.accountNameColumn,
      bankNameColumn: m.bankNameColumn === oldName ? clean : m.bankNameColumn,
      bankCodeColumn: m.bankCodeColumn === oldName ? clean : m.bankCodeColumn,
    }));
    setSelectedColumns((prev) => prev.map((c) => (c === oldName ? clean : c)));
    setRenamingColumn(null);
    setError(null);
    setNotice(`Renamed column "${oldName}" to "${clean}".`);
  };

  const handleDownloadCsv = () => {
    const csv = exportSheetRowsToCsv(headers, rows);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const base = fileName.replace(/\.[^.]+$/, '') || 'validated-data';
    a.href = url;
    a.download = `${base}-edited.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const handleDownloadJson = () => {
    const json = JSON.stringify(rows, null, 2);
    const blob = new Blob([json], { type: 'application/json;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const base = fileName.replace(/\.[^.]+$/, '') || 'validated-data';
    a.href = url;
    a.download = `${base}-edited.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const filteredRowEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return rows
      .map((row, rowIndex) => ({ row, rowIndex }))
      .filter(({ row, rowIndex }) => {
        if (validation) {
          const hasIssues = Boolean(validation.rowIssuesMap[rowIndex]?.length);
          if (rowFilter === 'ISSUES' && !hasIssues) return false;
          if (rowFilter === 'VALID' && hasIssues) return false;
        }
        if (q) {
          return headers.some((h) =>
            String(row[h] ?? '').toLowerCase().includes(q),
          );
        }
        return true;
      });
  }, [headers, rowFilter, rows, searchQuery, validation]);

  const totalPages = Math.max(1, Math.ceil(filteredRowEntries.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageEntries = filteredRowEntries.slice(
    (safePage - 1) * PAGE_SIZE,
    safePage * PAGE_SIZE,
  );

  const visibleRowIndices = pageEntries.map((e) => e.rowIndex);
  const allVisibleRowsSelected =
    visibleRowIndices.length > 0 &&
    visibleRowIndices.every((idx) => selectedRowIndices.includes(idx));

  const toggleAllVisibleRows = () => {
    if (allVisibleRowsSelected) {
      const visibleSet = new Set(visibleRowIndices);
      setSelectedRowIndices((prev) => prev.filter((i) => !visibleSet.has(i)));
    } else {
      setSelectedRowIndices((prev) =>
        Array.from(new Set([...prev, ...visibleRowIndices])),
      );
    }
  };

  const bankSuggestionsListId = 'm2-nigerian-banks-datalist';

  return (
    <section className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-4">
      <datalist id={bankSuggestionsListId}>
        {NIGERIAN_BANKS.map((b) => (
          <option key={b.code} value={b.name}>
            {b.code}
          </option>
        ))}
      </datalist>

      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-100 pb-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <FileSpreadsheet className="w-5 h-5 text-blue-700 shrink-0" />
            <h2 className="text-base sm:text-lg font-semibold text-slate-900 truncate">
              {hasSheet
                ? `Validation Sheet — ${fileName}`
                : 'Validation Sheet Builder & File Editor'}
            </h2>
          </div>
          <p className="text-xs text-slate-600 mt-0.5">
            Default columns: <strong>1. S/N</strong>, <strong>2. Name of Account</strong>, <strong>3. Bank Name</strong>, <strong>4. Account Number</strong>. Invalid cells highlight in <strong className="text-rose-700">red</strong>.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <input
            ref={fileInputRef}
            type="file"
            accept=".xlsx,.csv,.tsv,.json,.xml,.txt"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void loadFile(f, 0);
            }}
          />
          <button
            type="button"
            disabled={loadingFile}
            onClick={() => fileInputRef.current?.click()}
            className="min-h-[40px] px-4 py-2 inline-flex items-center gap-2 rounded-lg bg-blue-700 hover:bg-blue-800 text-xs font-semibold text-white disabled:opacity-60 whitespace-nowrap"
          >
            <Upload className="w-4 h-4" />
            <span>
              {loadingFile
                ? 'Opening File...'
                : hasSheet
                  ? 'Upload File'
                  : 'Upload & Open File'}
            </span>
          </button>

          {hasSheet ? (
            <button
              type="button"
              onClick={clearSheet}
              className="min-h-[40px] px-3 py-2 inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              <X className="w-4 h-4" />
              <span>Close</span>
            </button>
          ) : null}
        </div>
      </div>

      {/* Team Admin / Super Admin Dynamic Total Columns & Total Rows Setup */}
      {canConfigureGrid ? (
        <div className="rounded-xl border border-blue-200 bg-blue-50/50 p-3.5 sm:p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <TableProperties className="w-4 h-4 text-blue-700 shrink-0" />
              <h3 className="text-xs sm:text-sm font-bold text-slate-900">
                Set Total Columns &amp; Total Rows (Admin Form Generator)
              </h3>
            </div>
            <span className="text-[11px] font-medium text-blue-900 bg-white border border-blue-200 rounded-md px-2 py-0.5">
              Team Admin / Super Admin
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3 items-end">
            {/* Total Columns + OK */}
            <div>
              <label
                htmlFor="validation-total-columns"
                className="block text-xs font-semibold text-slate-700 mb-1"
              >
                Total Columns (1–{MAX_COLUMNS})
              </label>
              <div className="flex items-center gap-1.5">
                <input
                  id="validation-total-columns"
                  type="number"
                  min={1}
                  max={MAX_COLUMNS}
                  value={totalColumnsInput}
                  onChange={(e) => setTotalColumnsInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleApplyTotalColumns();
                    }
                  }}
                  className="w-full min-h-[38px] px-3 rounded-lg border border-slate-300 bg-white text-sm font-mono text-slate-900 tabular-nums focus:outline-none focus:ring-2 focus:ring-blue-600/30 focus:border-blue-600"
                />
                <button
                  type="button"
                  onClick={handleApplyTotalColumns}
                  className="min-h-[38px] px-4 rounded-lg bg-blue-700 hover:bg-blue-800 text-xs font-bold text-white whitespace-nowrap shrink-0 cursor-pointer"
                >
                  OK
                </button>
              </div>
            </div>

            {/* Total Rows + OK */}
            <div>
              <label
                htmlFor="validation-total-rows"
                className="block text-xs font-semibold text-slate-700 mb-1"
              >
                Total Rows (1–{MAX_ROWS})
              </label>
              <div className="flex items-center gap-1.5">
                <input
                  id="validation-total-rows"
                  type="number"
                  min={1}
                  max={MAX_ROWS}
                  value={totalRowsInput}
                  onChange={(e) => setTotalRowsInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleApplyTotalRows();
                    }
                  }}
                  className="w-full min-h-[38px] px-3 rounded-lg border border-slate-300 bg-white text-sm font-mono text-slate-900 tabular-nums focus:outline-none focus:ring-2 focus:ring-blue-600/30 focus:border-blue-600"
                />
                <button
                  type="button"
                  onClick={handleApplyTotalRows}
                  className="min-h-[38px] px-4 rounded-lg bg-blue-700 hover:bg-blue-800 text-xs font-bold text-white whitespace-nowrap shrink-0 cursor-pointer"
                >
                  OK
                </button>
              </div>
            </div>

            {/* Quick Generate / Reset Actions */}
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  const cols = Math.max(1, Math.min(MAX_COLUMNS, Number(totalColumnsInput) || 4));
                  const rws = Math.max(1, Math.min(MAX_ROWS, Number(totalRowsInput) || 10));
                  generateDefaultSheet(cols, rws);
                }}
                className="flex-1 min-h-[38px] px-3.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-xs font-semibold text-white whitespace-nowrap inline-flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <TableProperties className="w-3.5 h-3.5" />
                <span>{hasSheet ? 'Generate New Form' : 'Generate Form'}</span>
              </button>

              {hasSheet ? (
                <button
                  type="button"
                  onClick={handleResetDefaultHeaders}
                  title="Reset headers to S/N, Name of Account, Bank Name, Account Number"
                  className="min-h-[38px] px-3 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 inline-flex items-center gap-1 whitespace-nowrap cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Default Headers</span>
                </button>
              ) : null}
            </div>
          </div>

          <p className="text-[11px] text-slate-600">
            Default column order: <strong>Col 1: S/N</strong> · <strong>Col 2: Name of Account</strong> · <strong>Col 3: Bank Name</strong> · <strong>Col 4: Account Number</strong>. Check any column header or row box below to delete only that selected column or row.
          </p>
        </div>
      ) : null}

      {error ? <ErrorState title="Validation sheet notice" message={error} /> : null}
      {notice ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex-1 min-w-[200px]">
            <SuccessBanner message={notice} />
          </div>
          {undoSnapshot ? (
            <button
              type="button"
              onClick={handleUndo}
              className="min-h-[36px] px-3 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-800 inline-flex items-center gap-1.5 shrink-0 cursor-pointer"
            >
              <Undo2 className="w-3.5 h-3.5" />
              <span>Undo</span>
            </button>
          ) : null}
        </div>
      ) : null}

      {!hasSheet ? (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {canConfigureGrid ? (
            <button
              type="button"
              onClick={() =>
                generateDefaultSheet(
                  Math.max(1, Math.min(MAX_COLUMNS, Number(totalColumnsInput) || 4)),
                  Math.max(1, Math.min(MAX_ROWS, Number(totalRowsInput) || 10)),
                )
              }
              className="rounded-xl border-2 border-dashed border-blue-300 bg-blue-50/40 p-7 text-center space-y-2.5 cursor-pointer hover:border-blue-500 hover:bg-blue-50 transition-colors"
            >
              <TableProperties className="w-10 h-10 text-blue-700 mx-auto" />
              <div>
                <p className="text-sm font-semibold text-slate-900">
                  Generate Default Validation Form ({totalColumnsInput || 4} Cols × {totalRowsInput || 10} Rows)
                </p>
                <p className="text-xs text-slate-600 mt-1">
                  Starts immediately with <strong>S/N</strong>, <strong>Name of Account</strong>, <strong>Bank Name</strong>, and <strong>Account Number</strong>.
                </p>
              </div>
            </button>
          ) : null}

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className={`rounded-xl border-2 border-dashed border-slate-300 bg-slate-50/70 p-7 text-center space-y-2.5 cursor-pointer hover:border-blue-400 hover:bg-blue-50/20 transition-colors ${
              canConfigureGrid ? '' : 'md:col-span-2'
            }`}
          >
            <FileSpreadsheet className="w-10 h-10 text-blue-600 mx-auto" />
            <div>
              <p className="text-sm font-semibold text-slate-900">
                Click to upload &amp; open your file
              </p>
              <p className="text-xs text-slate-600 mt-1">
                Supports Excel (.xlsx), CSV, TSV, JSON, XML, and TXT. Every cell opens immediately for editing, deleting, and account validation.
              </p>
            </div>
          </button>
        </div>
      ) : (
        <div className="space-y-4">
          {truncated ? (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
              Showing the first 5,000 rows for smooth editing. For larger Excel files, use the background validation job below.
            </div>
          ) : null}

          {/* Multi-sheet selector for Excel files */}
          {sheetNames.length > 1 && sourceFile ? (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-semibold text-slate-700">Worksheet:</span>
              {sheetNames.map((name, idx) => (
                <button
                  key={name}
                  type="button"
                  onClick={() => void loadFile(sourceFile, idx)}
                  className={`px-3 py-1.5 rounded-lg border font-medium transition-colors ${
                    idx === selectedSheetIndex
                      ? 'bg-blue-700 text-white border-blue-700'
                      : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
                  }`}
                >
                  {name}
                </button>
              ))}
            </div>
          ) : null}

          {/* Column Mapping Bar */}
          <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-3.5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs font-semibold uppercase tracking-wide text-slate-700">
                Confirm Columns to Validate (S/N · Name of Account · Bank Name · Account Number)
              </p>
              <button
                type="button"
                onClick={handleRunValidation}
                className="min-h-[40px] px-4 py-2 inline-flex items-center gap-2 rounded-lg bg-rose-600 hover:bg-rose-700 text-xs font-semibold text-white shadow-sm whitespace-nowrap cursor-pointer"
              >
                <ShieldAlert className="w-4 h-4" />
                <span>
                  {validationEnabled ? 'Re-Run Validation' : 'Run Validation'}
                </span>
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 text-xs">
              <div>
                <label className="block font-medium text-slate-600 mb-1">
                  1. S/N (Serial No)
                </label>
                <select
                  value={mapping.serialNumberColumn ?? ''}
                  onChange={(e) =>
                    setMapping((m) => ({
                      ...m,
                      serialNumberColumn: e.target.value,
                    }))
                  }
                  className="w-full min-h-[38px] px-2.5 rounded-lg border border-slate-300 bg-white text-slate-900"
                >
                  <option value="">(Skip)</option>
                  {headers.map((h) => (
                    <option key={h} value={h}>
                      {h}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block font-medium text-slate-600 mb-1">
                  2. Name of Account
                </label>
                <select
                  value={mapping.accountNameColumn}
                  onChange={(e) =>
                    setMapping((m) => ({
                      ...m,
                      accountNameColumn: e.target.value,
                    }))
                  }
                  className="w-full min-h-[38px] px-2.5 rounded-lg border border-slate-300 bg-white text-slate-900"
                >
                  <option value="">(Skip)</option>
                  {headers.map((h) => (
                    <option key={h} value={h}>
                      {h}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block font-medium text-slate-600 mb-1">
                  3. Bank Name
                </label>
                <select
                  value={mapping.bankNameColumn}
                  onChange={(e) =>
                    setMapping((m) => ({
                      ...m,
                      bankNameColumn: e.target.value,
                    }))
                  }
                  className="w-full min-h-[38px] px-2.5 rounded-lg border border-slate-300 bg-white text-slate-900"
                >
                  <option value="">(Skip)</option>
                  {headers.map((h) => (
                    <option key={h} value={h}>
                      {h}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block font-medium text-slate-600 mb-1">
                  4. Account Number
                </label>
                <select
                  value={mapping.accountNumberColumn}
                  onChange={(e) =>
                    setMapping((m) => ({
                      ...m,
                      accountNumberColumn: e.target.value,
                    }))
                  }
                  className="w-full min-h-[38px] px-2.5 rounded-lg border border-slate-300 bg-white text-slate-900"
                >
                  <option value="">(Skip)</option>
                  {headers.map((h) => (
                    <option key={h} value={h}>
                      {h}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block font-medium text-slate-600 mb-1">
                  Bank Code (Optional)
                </label>
                <select
                  value={mapping.bankCodeColumn}
                  onChange={(e) =>
                    setMapping((m) => ({
                      ...m,
                      bankCodeColumn: e.target.value,
                    }))
                  }
                  className="w-full min-h-[38px] px-2.5 rounded-lg border border-slate-300 bg-white text-slate-900"
                >
                  <option value="">(None)</option>
                  {headers.map((h) => (
                    <option key={h} value={h}>
                      {h}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </div>

          {/* RED Issues Summary Panel (after validation runs) */}
          {validation ? (
            <div
              className={`rounded-xl border p-4 space-y-3 ${
                validation.totalIssues > 0
                  ? 'border-rose-300 bg-rose-50/70'
                  : 'border-emerald-300 bg-emerald-50/70'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  {validation.totalIssues > 0 ? (
                    <AlertCircle className="w-5 h-5 text-rose-600 shrink-0" />
                  ) : (
                    <CheckCircle2 className="w-5 h-5 text-emerald-700 shrink-0" />
                  )}
                  <div>
                    <h3
                      className={`text-sm font-bold ${
                        validation.totalIssues > 0
                          ? 'text-rose-900'
                          : 'text-emerald-900'
                      }`}
                    >
                      {validation.totalIssues > 0
                        ? `${validation.totalIssues} Validation Issue${validation.totalIssues === 1 ? '' : 's'} Found Across ${validation.issueRowCount} Row${validation.issueRowCount === 1 ? '' : 's'}`
                        : `All ${validation.totalRows} Rows Are Valid!`}
                    </h3>
                    <p
                      className={`text-xs ${
                        validation.totalIssues > 0
                          ? 'text-rose-700'
                          : 'text-emerald-800'
                      }`}
                    >
                      {validation.totalIssues > 0
                        ? 'Problem cells are highlighted in red below. Fix any cell directly and the warning clears automatically.'
                        : 'S/N, Name of Account, Bank Name, and Account Number checks passed with zero issues.'}
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-2 text-xs font-semibold tabular-nums">
                  <span className="px-2.5 py-1 rounded-md bg-white border border-slate-200 text-slate-800">
                    Total: {validation.totalRows}
                  </span>
                  <span className="px-2.5 py-1 rounded-md bg-emerald-100 border border-emerald-300 text-emerald-900">
                    Valid: {validation.validRowCount}
                  </span>
                  <span className="px-2.5 py-1 rounded-md bg-rose-600 text-white">
                    Issues: {validation.issueRowCount}
                  </span>
                </div>
              </div>

              {validation.totalIssues > 0 ? (
                <div className="flex flex-wrap gap-2">
                  {Object.entries(validation.summaryByCode).map(([code, count]) => (
                    <span
                      key={code}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-white border border-rose-300 text-[11px] font-semibold text-rose-800"
                    >
                      <span>{ISSUE_LABELS[code] ?? code}:</span>
                      <span className="font-mono tabular-nums text-rose-700">
                        {count}
                      </span>
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}

          {/* Toolbar: Add/Delete Selected Rows & Columns, Re-number S/N, Filter, Search, Download */}
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleAddRow}
                className="min-h-[36px] px-3 py-1.5 inline-flex items-center gap-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-xs font-semibold text-white whitespace-nowrap cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Row</span>
              </button>

              <button
                type="button"
                onClick={() => setAddingColumnName('')}
                className="min-h-[36px] px-3 py-1.5 inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white text-xs font-semibold text-slate-800 hover:bg-slate-50 whitespace-nowrap cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Column</span>
              </button>

              {mapping.serialNumberColumn ? (
                <button
                  type="button"
                  onClick={handleRenumberSerial}
                  title="Re-number S/N sequentially 1, 2, 3..."
                  className="min-h-[36px] px-3 py-1.5 inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white text-xs font-semibold text-slate-700 hover:bg-slate-50 whitespace-nowrap cursor-pointer"
                >
                  <ListOrdered className="w-3.5 h-3.5" />
                  <span>Re-number S/N</span>
                </button>
              ) : null}

              {selectedColumns.length > 0 ? (
                <button
                  type="button"
                  onClick={() => deleteColumnsList(selectedColumns)}
                  className="min-h-[36px] px-3 py-1.5 inline-flex items-center gap-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-xs font-semibold text-white whitespace-nowrap cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>
                    Delete Selected Column{selectedColumns.length === 1 ? '' : 's'} ({selectedColumns.length})
                  </span>
                </button>
              ) : null}

              {selectedRowIndices.length > 0 ? (
                <button
                  type="button"
                  onClick={handleDeleteSelectedRows}
                  className="min-h-[36px] px-3 py-1.5 inline-flex items-center gap-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-xs font-semibold text-white whitespace-nowrap cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>
                    Delete Selected Row{selectedRowIndices.length === 1 ? '' : 's'} ({selectedRowIndices.length})
                  </span>
                </button>
              ) : null}

              {validation ? (
                <div className="inline-flex rounded-lg border border-slate-200 overflow-hidden text-xs font-semibold">
                  {(
                    [
                      ['ALL', `All (${rows.length})`],
                      ['ISSUES', `Issues (${validation.issueRowCount})`],
                      ['VALID', `Valid (${validation.validRowCount})`],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => {
                        setRowFilter(key);
                        setPage(1);
                      }}
                      className={`px-3 py-1.5 transition-colors cursor-pointer ${
                        rowFilter === key
                          ? key === 'ISSUES'
                            ? 'bg-rose-600 text-white'
                            : 'bg-blue-700 text-white'
                          : 'bg-white text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => {
                    setSearchQuery(e.target.value);
                    setPage(1);
                  }}
                  placeholder="Search rows..."
                  className="min-h-[36px] pl-8 pr-3 rounded-lg border border-slate-300 bg-slate-50 text-xs w-44 sm:w-52"
                />
              </div>

              <button
                type="button"
                onClick={handleDownloadCsv}
                className="min-h-[36px] px-3 py-1.5 inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white text-xs font-semibold text-slate-800 hover:bg-slate-50 whitespace-nowrap cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>CSV</span>
              </button>

              <button
                type="button"
                onClick={handleDownloadJson}
                className="min-h-[36px] px-3 py-1.5 inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white text-xs font-semibold text-slate-800 hover:bg-slate-50 whitespace-nowrap cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>JSON</span>
              </button>

              {onSendXlsxToServerJob &&
              sourceFile &&
              sourceFile.name.toLowerCase().endsWith('.xlsx') ? (
                <button
                  type="button"
                  onClick={() => onSendXlsxToServerJob(sourceFile)}
                  className="min-h-[36px] px-3 py-1.5 inline-flex items-center gap-1.5 rounded-lg border border-blue-200 bg-blue-50 text-xs font-semibold text-blue-800 hover:bg-blue-100 whitespace-nowrap cursor-pointer"
                >
                  <FileSpreadsheet className="w-3.5 h-3.5" />
                  <span>Full Bank Job</span>
                </button>
              ) : null}
            </div>
          </div>

          {/* Inline Add Column prompt */}
          {addingColumnName !== null ? (
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-blue-200 bg-blue-50/50 p-3">
              <input
                type="text"
                autoFocus
                value={addingColumnName}
                onChange={(e) => setAddingColumnName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleConfirmAddColumn();
                  }
                }}
                placeholder="New column name (e.g. Bank Code, Phone, Notes)"
                className="flex-1 min-w-[200px] min-h-[36px] px-3 rounded-lg border border-slate-300 bg-white text-xs"
              />
              <button
                type="button"
                disabled={!addingColumnName.trim()}
                onClick={handleConfirmAddColumn}
                className="min-h-[36px] px-3.5 rounded-lg bg-blue-700 text-white text-xs font-semibold disabled:opacity-50 cursor-pointer"
              >
                Save Column
              </button>
              <button
                type="button"
                onClick={() => setAddingColumnName(null)}
                className="min-h-[36px] px-3 rounded-lg border border-slate-300 bg-white text-xs text-slate-700 cursor-pointer"
              >
                Cancel
              </button>
            </div>
          ) : null}

          {/* Editable Data Grid with Selectable Columns & Rows + RED Validation Highlights */}
          <div className="overflow-x-auto border border-slate-200 rounded-xl">
            <table className="w-full text-left text-xs border-collapse">
              <thead className="bg-slate-100 text-slate-700 border-b border-slate-200 sticky top-0">
                <tr>
                  <th className="px-2 py-2.5 w-10 text-center">
                    <input
                      type="checkbox"
                      checked={allVisibleRowsSelected}
                      onChange={toggleAllVisibleRows}
                      aria-label="Select all visible rows"
                      className="rounded border-slate-300 text-rose-600 focus:ring-rose-500 cursor-pointer"
                    />
                  </th>
                  <th className="px-2 py-2.5 font-semibold w-12 text-center">#</th>
                  {headers.map((h) => {
                    const isColSelected = selectedColumns.includes(h);
                    const isRenaming = renamingColumn === h;
                    const badge =
                      h === mapping.serialNumberColumn
                        ? { text: 'S/N', cls: 'text-slate-700 bg-white border-slate-300' }
                        : h === mapping.accountNameColumn
                          ? { text: 'Name', cls: 'text-slate-700 bg-white border-slate-200' }
                          : h === mapping.bankNameColumn
                            ? { text: 'Bank', cls: 'text-emerald-700 bg-emerald-50 border-emerald-200' }
                            : h === mapping.accountNumberColumn
                              ? { text: 'Acct', cls: 'text-blue-700 bg-blue-50 border-blue-200' }
                              : null;

                    return (
                      <th
                        key={h}
                        className={`px-2.5 py-2 font-semibold align-top transition-colors ${
                          h === mapping.serialNumberColumn ? 'min-w-[110px]' : 'min-w-[175px]'
                        } ${isColSelected ? 'bg-rose-100 text-rose-950' : ''}`}
                      >
                        <div className="flex items-center justify-between gap-1.5 mb-1">
                          <label className="inline-flex items-center gap-1.5 cursor-pointer text-[11px] font-medium text-slate-600">
                            <input
                              type="checkbox"
                              checked={isColSelected}
                              onChange={() => toggleColumnSelection(h)}
                              aria-label={`Select column ${h}`}
                              className="rounded border-slate-300 text-rose-600 focus:ring-rose-500 cursor-pointer"
                            />
                            <span>{isColSelected ? 'Selected' : 'Select'}</span>
                          </label>

                          <div className="flex items-center gap-1 shrink-0">
                            {canConfigureGrid ? (
                              <button
                                type="button"
                                onClick={() => {
                                  setRenamingColumn(h);
                                  setRenamingValue(h);
                                }}
                                aria-label={`Rename column ${h}`}
                                title="Rename column"
                                className="p-1 rounded hover:bg-white/80 text-slate-500 hover:text-slate-800 cursor-pointer"
                              >
                                <Pencil className="w-3 h-3" />
                              </button>
                            ) : null}
                            {headers.length > 1 ? (
                              <button
                                type="button"
                                onClick={() => deleteColumnsList([h])}
                                aria-label={`Delete column ${h}`}
                                title={`Delete column "${h}"`}
                                className="p-1 rounded hover:bg-rose-200/70 text-rose-600 hover:text-rose-800 cursor-pointer"
                              >
                                <Trash2 className="w-3 h-3" />
                              </button>
                            ) : null}
                          </div>
                        </div>

                        {isRenaming ? (
                          <div className="flex items-center gap-1">
                            <input
                              type="text"
                              autoFocus
                              value={renamingValue}
                              onChange={(e) => setRenamingValue(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  handleCommitRenameColumn();
                                } else if (e.key === 'Escape') {
                                  setRenamingColumn(null);
                                }
                              }}
                              className="w-full min-w-[90px] px-2 py-1 text-xs rounded border border-blue-400 bg-white text-slate-900"
                            />
                            <button
                              type="button"
                              onClick={handleCommitRenameColumn}
                              aria-label="Save column name"
                              className="p-1 rounded bg-blue-700 text-white cursor-pointer"
                            >
                              <Check className="w-3 h-3" />
                            </button>
                          </div>
                        ) : (
                          <div className="flex items-center gap-1.5">
                            <span className="truncate font-bold text-slate-900">{h}</span>
                            {badge ? (
                              <span
                                className={`text-[10px] font-mono font-bold border rounded px-1 shrink-0 ${badge.cls}`}
                              >
                                {badge.text}
                              </span>
                            ) : null}
                          </div>
                        )}
                      </th>
                    );
                  })}
                  <th className="px-2.5 py-2.5 font-semibold w-14 text-center">Del</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 bg-white">
                {pageEntries.length === 0 ? (
                  <tr>
                    <td
                      colSpan={headers.length + 3}
                      className="px-4 py-8 text-center text-slate-500 text-xs"
                    >
                      {rowFilter === 'ISSUES'
                        ? 'No rows with validation issues.'
                        : 'No matching rows. Click "Add Row" to insert data.'}
                    </td>
                  </tr>
                ) : (
                  pageEntries.map(({ row, rowIndex }) => {
                    const rowIssues = validation?.rowIssuesMap[rowIndex] ?? [];
                    const rowHasError = rowIssues.length > 0;
                    const isRowSelected = selectedRowIndices.includes(rowIndex);
                    return (
                      <tr
                        key={rowIndex}
                        className={
                          isRowSelected
                            ? 'bg-rose-50/75'
                            : rowHasError
                              ? 'bg-rose-50/40'
                              : 'hover:bg-slate-50/60'
                        }
                      >
                        <td className="px-2 py-2.5 text-center align-top">
                          <input
                            type="checkbox"
                            checked={isRowSelected}
                            onChange={() => toggleRowSelection(rowIndex)}
                            aria-label={`Select row ${rowIndex + 1}`}
                            className="rounded border-slate-300 text-rose-600 focus:ring-rose-500 cursor-pointer"
                          />
                        </td>

                        <td className="px-2 py-2 text-center align-top">
                          <span
                            className={`inline-flex items-center justify-center min-w-[26px] h-6 px-1 rounded font-mono text-[11px] font-semibold tabular-nums ${
                              rowHasError
                                ? 'bg-rose-600 text-white'
                                : validation
                                  ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                                  : 'text-slate-500'
                            }`}
                          >
                            {rowIndex + 1}
                          </span>
                        </td>

                        {headers.map((h) => {
                          const cellIssues =
                            validation?.cellIssuesMap[`${rowIndex}::${h}`] ?? [];
                          const hasCellError = cellIssues.length > 0;
                          const isColSelected = selectedColumns.includes(h);
                          const isBankNameCol = h === mapping.bankNameColumn;
                          const isNumericCol =
                            h === mapping.accountNumberColumn ||
                            h === mapping.serialNumberColumn;

                          return (
                            <td
                              key={h}
                              className={`px-2 py-1.5 align-top transition-colors ${
                                isColSelected ? 'bg-rose-50/80' : ''
                              }`}
                            >
                              <input
                                type="text"
                                list={
                                  isBankNameCol ? bankSuggestionsListId : undefined
                                }
                                value={row[h] ?? ''}
                                onChange={(e) =>
                                  updateCell(rowIndex, h, e.target.value)
                                }
                                placeholder={
                                  h === mapping.serialNumberColumn
                                    ? String(rowIndex + 1)
                                    : h === mapping.accountNumberColumn
                                      ? '10-digit acct no.'
                                      : h === mapping.bankNameColumn
                                        ? 'Select bank...'
                                        : ''
                                }
                                aria-label={`Row ${rowIndex + 1} ${h}`}
                                className={`w-full min-h-[34px] px-2 rounded-md text-xs transition-colors focus:outline-none focus:ring-2 ${
                                  hasCellError
                                    ? 'border-2 border-rose-500 bg-rose-50 text-rose-950 font-semibold focus:ring-rose-500'
                                    : 'border border-slate-200 bg-white text-slate-900 focus:border-blue-500 focus:ring-blue-500/30'
                                } ${isNumericCol ? 'font-mono tabular-nums' : ''}`}
                              />
                              {hasCellError ? (
                                <div className="mt-1 space-y-0.5">
                                  {cellIssues.map((iss, i) => (
                                    <div key={i} className="text-[11px] leading-tight">
                                      <p className="font-semibold text-rose-700">
                                        {iss.message}
                                      </p>
                                      {iss.suggestion ? (
                                        <p className="text-rose-600/90 mt-0.5">
                                          {iss.suggestion}
                                        </p>
                                      ) : null}
                                    </div>
                                  ))}
                                </div>
                              ) : null}
                            </td>
                          );
                        })}

                        <td className="px-2 py-2 text-center align-top">
                          <button
                            type="button"
                            onClick={() => handleDeleteRow(rowIndex)}
                            aria-label={`Delete row ${rowIndex + 1}`}
                            title={`Delete row ${rowIndex + 1}`}
                            className="min-h-[32px] min-w-[32px] inline-flex items-center justify-center rounded-md border border-rose-200 text-rose-700 hover:bg-rose-50 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          {totalPages > 1 ? (
            <div className="flex items-center justify-between gap-2 text-xs text-slate-600">
              <span>
                Showing {(safePage - 1) * PAGE_SIZE + 1}–
                {Math.min(safePage * PAGE_SIZE, filteredRowEntries.length)} of{' '}
                {filteredRowEntries.length} rows
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={safePage <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white font-medium disabled:opacity-40 cursor-pointer"
                >
                  Previous
                </button>
                <span className="font-mono tabular-nums">
                  {safePage} / {totalPages}
                </span>
                <button
                  type="button"
                  disabled={safePage >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white font-medium disabled:opacity-40 cursor-pointer"
                >
                  Next
                </button>
              </div>
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}
