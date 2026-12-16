import { useRef, useCallback, useEffect, useState } from 'react';
import pageSpec from '../../shared/documentPageSpec.json';
import './RichTextEditor.css';

const HEADING_OPTIONS = [
  { label: 'Normal text', value: 'P' },
  { label: 'Heading 1', value: 'H1' },
  { label: 'Heading 2', value: 'H2' },
  { label: 'Heading 3', value: 'H3' },
  { label: 'Heading 4', value: 'H4' },
  { label: 'Heading 5', value: 'H5' },
  { label: 'Heading 6', value: 'H6' },
  { label: 'Quote', value: 'BLOCKQUOTE' },
];

const FONT_FAMILY_OPTIONS = [
  { label: 'Default Font', value: '' },
  // Universal / Latin
  { label: 'Noto Sans (Universal)', value: "'Noto Sans', Arial, sans-serif" },
  { label: 'Arial', value: 'Arial, Helvetica, sans-serif' },
  { label: 'Helvetica', value: 'Helvetica, Arial, sans-serif' },
  { label: 'Times New Roman', value: "'Times New Roman', serif" },
  { label: 'Georgia', value: 'Georgia, serif' },
  { label: 'Garamond', value: 'Garamond, serif' },
  { label: 'Calibri', value: 'Calibri, Candara, sans-serif' },
  { label: 'Verdana', value: 'Verdana, Geneva, sans-serif' },
  { label: 'Tahoma', value: 'Tahoma, Geneva, sans-serif' },
  { label: 'Courier New', value: "'Courier New', monospace" },
  // Amharic / Ethiopic
  { label: 'Amharic — Noto Sans Ethiopic', value: "'Noto Sans Ethiopic', 'Nyala', 'Abyssinica SIL', sans-serif" },
  { label: 'Amharic — Noto Serif Ethiopic', value: "'Noto Serif Ethiopic', 'Abyssinica SIL', serif" },
  // Arabic
  { label: 'Arabic — Noto Sans Arabic', value: "'Noto Sans Arabic', 'Segoe UI', Tahoma, sans-serif" },
  { label: 'Arabic — Amiri (Traditional)', value: "'Amiri', 'Traditional Arabic', serif" },
  // Chinese
  { label: 'Chinese — Noto Sans SC (Simplified)', value: "'Noto Sans SC', 'Microsoft YaHei', 'PingFang SC', sans-serif" },
  { label: 'Chinese — Noto Sans TC (Traditional)', value: "'Noto Sans TC', 'Microsoft JhengHei', 'PingFang TC', sans-serif" },
];

// document.execCommand('fontSize') only accepts legacy sizes 1-7; map to real pixel values via CSS override after insert.
const FONT_SIZE_OPTIONS = [
  { label: '8px', value: '1' },
  { label: '10px', value: '1' },
  { label: '12px', value: '2' },
  { label: '13px', value: '2' },
  { label: '14px', value: '3' },
  { label: '16px', value: '3' },
  { label: '18px', value: '4' },
  { label: '20px', value: '4' },
  { label: '24px', value: '5' },
  { label: '28px', value: '5' },
  { label: '32px', value: '6' },
  { label: '36px', value: '6' },
  { label: '48px', value: '7' },
  { label: '72px', value: '7' },
];
// Legacy execCommand sizes only give 7 buckets, so real px values are re-mapped onto the
// element it just wrapped, keyed by the option's own label (see handleFontSizeChange).
const FONT_SIZE_PX_BY_LABEL = FONT_SIZE_OPTIONS.reduce((acc, o) => ({ ...acc, [o.label]: o.label }), {});

/* Note: these are colors for the DOCUMENT CONTENT the user is authoring (letters,
   templates), not app UI chrome — the app's strict navy/blue/white system governs
   the interface around this editor, not the palette users write their documents in. */
const TEXT_COLOR_SWATCHES = ['#1a1a2e', '#b91c1c', '#c2410c', '#a16207', '#166534', '#0e7490', '#1d4ed8', '#6d28d9', '#831843', '#525252', '#ffffff'];
const HIGHLIGHT_SWATCHES = ['transparent', '#fef08a', '#bbf7d0', '#bfdbfe', '#fbcfe8', '#fed7aa', '#e9d5ff', '#d1d5db'];

/* ---------- small inline icon set (stroke-based, consistent 18x18 grid) ---------- */
/* ---------- High-visibility toolbar symbols & icons ---------- */
const IconSvg = ({ children, viewBox = '0 0 24 24' }) => (
  <svg
    width="18"
    height="18"
    viewBox={viewBox}
    fill="none"
    stroke="currentColor"
    strokeWidth="2.2"
    strokeLinecap="round"
    strokeLinejoin="round"
    style={{ width: '18px', height: '18px', minWidth: '18px', minHeight: '18px', display: 'block', flexShrink: 0 }}
  >
    {children}
  </svg>
);

const IconUndo = () => (
  <IconSvg>
    <path d="M3 7v6h6" />
    <path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13" />
  </IconSvg>
);

const IconRedo = () => (
  <IconSvg>
    <path d="M21 7v6h-6" />
    <path d="M3 17a9 9 0 0 1 9-9 9 9 0 0 1 6 2.3l3 2.7" />
  </IconSvg>
);

const IconBold = () => (
  <strong style={{ fontSize: '15px', fontWeight: 800, fontFamily: 'serif', lineHeight: 1, display: 'block' }}>B</strong>
);

const IconItalic = () => (
  <em style={{ fontSize: '15px', fontStyle: 'italic', fontWeight: 700, fontFamily: 'serif', lineHeight: 1, display: 'block' }}>I</em>
);

const IconUnderline = () => (
  <u style={{ fontSize: '14px', fontWeight: 700, textDecoration: 'underline', textUnderlineOffset: '2px', lineHeight: 1, display: 'block' }}>U</u>
);

const IconStrike = () => (
  <s style={{ fontSize: '14px', fontWeight: 700, textDecoration: 'line-through', lineHeight: 1, display: 'block' }}>S</s>
);

const IconSub = () => (
  <span style={{ fontSize: '13px', fontWeight: 700, lineHeight: 1, display: 'inline-flex', alignItems: 'baseline' }}>
    X<sub style={{ fontSize: '9px', fontWeight: 700, bottom: '-2px', position: 'relative' }}>2</sub>
  </span>
);

const IconSup = () => (
  <span style={{ fontSize: '13px', fontWeight: 700, lineHeight: 1, display: 'inline-flex', alignItems: 'baseline' }}>
    X<sup style={{ fontSize: '9px', fontWeight: 700, top: '-4px', position: 'relative' }}>2</sup>
  </span>
);

const IconAlignLeft = () => (
  <IconSvg>
    <line x1="3" y1="6" x2="21" y2="6" />
    <line x1="3" y1="12" x2="11" y2="12" />
    <line x1="3" y1="18" x2="17" y2="18" />
  </IconSvg>
);

const IconAlignCenter = () => (
  <IconSvg>
    <line x1="3" y1="6" x2="21" y2="6" />
    <line x1="6" y1="12" x2="18" y2="12" />
    <line x1="4" y1="18" x2="20" y2="18" />
  </IconSvg>
);

const IconAlignRight = () => (
  <IconSvg>
    <line x1="3" y1="6" x2="21" y2="6" />
    <line x1="13" y1="12" x2="21" y2="12" />
    <line x1="7" y1="18" x2="21" y2="18" />
  </IconSvg>
);

const IconAlignJustify = () => (
  <IconSvg>
    <line x1="3" y1="6" x2="21" y2="6" />
    <line x1="3" y1="12" x2="21" y2="12" />
    <line x1="3" y1="18" x2="21" y2="18" />
  </IconSvg>
);

const IconBullets = () => (
  <IconSvg strokeWidth="2">
    <line x1="9" y1="6" x2="21" y2="6" />
    <line x1="9" y1="12" x2="21" y2="12" />
    <line x1="9" y1="18" x2="21" y2="18" />
    <circle cx="4" cy="6" r="2" fill="currentColor" stroke="none" />
    <circle cx="4" cy="12" r="2" fill="currentColor" stroke="none" />
    <circle cx="4" cy="18" r="2" fill="currentColor" stroke="none" />
  </IconSvg>
);

const IconNumbers = () => (
  <IconSvg strokeWidth="2">
    <line x1="10" y1="6" x2="21" y2="6" />
    <line x1="10" y1="12" x2="21" y2="12" />
    <line x1="10" y1="18" x2="21" y2="18" />
    <text x="2" y="7" fontSize="7" fontWeight="700" fill="currentColor" stroke="none" fontFamily="sans-serif">1</text>
    <text x="2" y="13.5" fontSize="7" fontWeight="700" fill="currentColor" stroke="none" fontFamily="sans-serif">2</text>
    <text x="2" y="20" fontSize="7" fontWeight="700" fill="currentColor" stroke="none" fontFamily="sans-serif">3</text>
  </IconSvg>
);

const IconIndentIn = () => (
  <IconSvg>
    <polyline points="13 8 17 12 13 16" />
    <line x1="3" y1="12" x2="17" y2="12" />
    <line x1="3" y1="6" x2="21" y2="6" />
    <line x1="3" y1="18" x2="21" y2="18" />
  </IconSvg>
);

const IconIndentOut = () => (
  <IconSvg>
    <polyline points="7 8 3 12 7 16" />
    <line x1="21" y1="12" x2="3" y2="12" />
    <line x1="21" y1="6" x2="11" y2="6" />
    <line x1="21" y1="18" x2="11" y2="18" />
  </IconSvg>
);

const IconLink = () => (
  <IconSvg>
    <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
    <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
  </IconSvg>
);

const IconClear = () => (
  <span style={{ fontSize: '13px', fontWeight: 800, lineHeight: 1, display: 'block' }}>✕</span>
);

const IconRule = () => (
  <span style={{ fontSize: '16px', fontWeight: 700, lineHeight: 1, display: 'block' }}>―</span>
);

const IconImage = () => (
  <IconSvg strokeWidth="2">
    <rect x="3" y="3" width="18" height="18" rx="2" />
    <circle cx="8.5" cy="8.5" r="1.5" />
    <polyline points="21 15 16 10 5 21" />
  </IconSvg>
);

const IconImgLeft = () => (
  <IconSvg strokeWidth="2">
    <rect x="3" y="5" width="8" height="8" rx="1" />
    <line x1="3" y1="16" x2="21" y2="16" />
    <line x1="3" y1="19" x2="15" y2="19" />
  </IconSvg>
);

const IconImgCenter = () => (
  <IconSvg strokeWidth="2">
    <rect x="8" y="5" width="8" height="8" rx="1" />
    <line x1="3" y1="16" x2="21" y2="16" />
    <line x1="6" y1="19" x2="18" y2="19" />
  </IconSvg>
);

const IconImgRight = () => (
  <IconSvg strokeWidth="2">
    <rect x="13" y="5" width="8" height="8" rx="1" />
    <line x1="3" y1="16" x2="21" y2="16" />
    <line x1="9" y1="19" x2="21" y2="19" />
  </IconSvg>
);

const IconZoomIn = () => (
  <IconSvg strokeWidth="2">
    <circle cx="11" cy="11" r="7" />
    <line x1="21" y1="21" x2="16" y2="16" />
    <line x1="11" y1="8" x2="11" y2="14" />
    <line x1="8" y1="11" x2="14" y2="11" />
  </IconSvg>
);

const IconZoomOut = () => (
  <IconSvg strokeWidth="2">
    <circle cx="11" cy="11" r="7" />
    <line x1="21" y1="21" x2="16" y2="16" />
    <line x1="8" y1="11" x2="14" y2="11" />
  </IconSvg>
);

const IconIf = () => (
  <span style={{ fontSize: '11px', fontWeight: 800, fontFamily: 'monospace', lineHeight: 1 }}>{'{if}'}</span>
);

const IconEach = () => (
  <span style={{ fontSize: '10px', fontWeight: 800, fontFamily: 'monospace', lineHeight: 1 }}>{'{loop}'}</span>
);

const IconTable = () => (
  <IconSvg strokeWidth="2">
    <rect x="3" y="3" width="18" height="18" rx="2" />
    <line x1="3" y1="9" x2="21" y2="9" />
    <line x1="3" y1="15" x2="21" y2="15" />
    <line x1="9" y1="3" x2="9" y2="21" />
    <line x1="15" y1="3" x2="15" y2="21" />
  </IconSvg>
);

const IconLtr = () => (
  <span style={{ fontSize: '10px', fontWeight: 800, letterSpacing: '-0.3px', lineHeight: 1, display: 'block' }}>LTR</span>
);

const IconRtl = () => (
  <span style={{ fontSize: '10px', fontWeight: 800, letterSpacing: '-0.3px', lineHeight: 1, display: 'block' }}>RTL</span>
);

/** Small toolbar button: icon + tooltip, consistent styling, optional active state. */
function ToolBtn({ onClick, title, active, children, disabled }) {
  return (
    <button
      type="button"
      className={`rte-btn${active ? ' rte-btn-active' : ''}`}
      onClick={onClick}
      title={title}
      aria-label={title}
      disabled={disabled}
      onMouseDown={(e) => e.preventDefault()} // keep the editor selection alive when clicking a toolbar button
    >
      {children}
    </button>
  );
}

/**
 * Reusable rich-text editor. Used three times (header / body / footer) so that
 * placeholders, formatting, and image insertion (logos/signatures) are available
 * everywhere, not just the body.
 *
 * Props:
 *  - value: current HTML string
 *  - onChange(html): fired on every edit
 *  - availableFields: [{ field_path, field_name }] for the placeholder dropdown
 *  - region: 'header' | 'body' | 'footer' (used for unique ids + placeholder button labels)
 *  - orientation: 'portrait' | 'landscape' (A4 page dimensions from documentPageSpec.json)
 *  - insertBlockRef: React ref — when assigned a function via ref.current = fn, calling
 *    ref.current(html) programmatically inserts an HTML block at the end of the editor.
 *    Used by TemplateForm to inject the locked signature block into the footer editor.
 */
export default function RichTextEditor({ value, onChange, availableFields = [], region = 'body', orientation = 'portrait', insertBlockRef }) {
  const normalizedOrientation = String(orientation || 'portrait').trim().toLowerCase() === 'landscape'
    ? 'landscape'
    : 'portrait';
  const orientationSpec = (pageSpec.orientations && pageSpec.orientations[normalizedOrientation]) || {
    label: normalizedOrientation === 'landscape' ? 'Landscape' : 'Portrait',
    dimensionsLabel: normalizedOrientation === 'landscape' ? '297 × 210 mm' : '210 × 297 mm',
    pageWidthPx: normalizedOrientation === 'landscape' ? 1123 : pageSpec.pageWidthPx,
    pageHeightPx: normalizedOrientation === 'landscape' ? 794 : pageSpec.pageHeightPx,
  };
  const maxContentWidthPx = Math.max(200, orientationSpec.pageWidthPx - pageSpec.pagePaddingPx * 2);
  const editorRef = useRef(null);
  const fileInputRef = useRef(null);
  const tableMenuRef = useRef(null);
  const savedRangeRef = useRef(null);

  const [showTableMenu, setShowTableMenu] = useState(false);
  const [tableRows, setTableRows] = useState(3);
  const [tableCols, setTableCols] = useState(3);
  const [tableHeader, setTableHeader] = useState(true);

  const [activeFormats, setActiveFormats] = useState({
    bold: false,
    italic: false,
    underline: false,
    strikeThrough: false,
    subscript: false,
    superscript: false,
    justifyLeft: false,
    justifyCenter: false,
    justifyRight: false,
    justifyFull: false,
    insertUnorderedList: false,
    insertOrderedList: false,
  });

  const updateActiveFormats = useCallback(() => {
    if (!editorRef.current) return;
    try {
      setActiveFormats({
        bold: document.queryCommandState('bold'),
        italic: document.queryCommandState('italic'),
        underline: document.queryCommandState('underline'),
        strikeThrough: document.queryCommandState('strikeThrough'),
        subscript: document.queryCommandState('subscript'),
        superscript: document.queryCommandState('superscript'),
        justifyLeft: document.queryCommandState('justifyLeft'),
        justifyCenter: document.queryCommandState('justifyCenter'),
        justifyRight: document.queryCommandState('justifyRight'),
        justifyFull: document.queryCommandState('justifyFull'),
        insertUnorderedList: document.queryCommandState('insertUnorderedList'),
        insertOrderedList: document.queryCommandState('insertOrderedList'),
      });
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    try {
      document.execCommand('defaultParagraphSeparator', false, 'p');
    } catch {
      // ignore
    }
  }, []);

  // Close table popover when clicking outside
  useEffect(() => {
    if (!showTableMenu) return;
    const handleClickOutside = (e) => {
      if (tableMenuRef.current && !tableMenuRef.current.contains(e.target)) {
        setShowTableMenu(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [showTableMenu]);

  // Keep the DOM in sync when `value` changes externally (e.g. prefill on edit mode)
  useEffect(() => {
    if (editorRef.current && editorRef.current.innerHTML !== value) {
      editorRef.current.innerHTML = value || '';
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  const emitChange = useCallback(() => {
    if (editorRef.current) {
      onChange(editorRef.current.innerHTML);
    }
  }, [onChange]);

  // Expose an imperative "insert HTML block" function to the parent (TemplateForm
  // uses this to inject the locked signature placeholder into the footer editor
  // without going through execCommand on an unfocused contentEditable).
  useEffect(() => {
    if (!insertBlockRef) return;
    insertBlockRef.current = (html) => {
      if (!editorRef.current) return;
      editorRef.current.focus();
      // Move caret to the very end, then insert
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(editorRef.current);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('insertHTML', false, html);
      emitChange();
    };
  // emitChange is stable (useCallback); insertBlockRef is a ref — neither changes
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [insertBlockRef]);

  const exec = (command, arg = null) => {
    editorRef.current?.focus();
    document.execCommand(command, false, arg);
    emitChange();
    updateActiveFormats();
  };

  const handleAlign = (alignment) => {
    editorRef.current?.focus();
    const cmdMap = {
      left: 'justifyLeft',
      center: 'justifyCenter',
      right: 'justifyRight',
      justify: 'justifyFull',
    };

    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0) {
      let node = sel.anchorNode;
      if (node && node.nodeType === 3) node = node.parentNode;
      const block = node?.closest('p, h1, h2, h3, h4, h5, h6, li, blockquote, div, td, th');
      if (block && editorRef.current?.contains(block)) {
        block.style.textAlign = alignment;
        block.setAttribute('align', alignment);
      }
    }

    if (cmdMap[alignment]) {
      document.execCommand(cmdMap[alignment], false, null);
    }
    emitChange();
    updateActiveFormats();
  };

  const handleHeadingChange = (e) => {
    exec('formatBlock', e.target.value);
    e.target.selectedIndex = 0;
  };

  const handleFontFamilyChange = (e) => {
    const fontVal = e.target.value;
    if (!fontVal) return;
    editorRef.current?.focus();
    const primaryName = fontVal.split(',')[0].replace(/['"]/g, '').trim();
    document.execCommand('fontName', false, primaryName);
    editorRef.current?.querySelectorAll(`font[face="${primaryName}"]`).forEach((el) => {
      el.style.fontFamily = fontVal;
    });
    emitChange();
  };

  const handleSetDirection = (dir) => {
    editorRef.current?.focus();
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return;
    let node = sel.anchorNode;
    if (node && node.nodeType === 3) node = node.parentNode;
    const block = node?.closest('p, h1, h2, h3, h4, h5, h6, li, blockquote, div, td, th');
    if (block && editorRef.current.contains(block)) {
      block.setAttribute('dir', dir);
      block.style.direction = dir;
      block.style.textAlign = dir === 'rtl' ? 'right' : 'left';
    } else {
      exec('formatBlock', 'p');
      const updatedSel = window.getSelection();
      let updatedNode = updatedSel?.anchorNode;
      if (updatedNode?.nodeType === 3) updatedNode = updatedNode.parentNode;
      const updatedBlock = updatedNode?.closest('p, div');
      if (updatedBlock && editorRef.current.contains(updatedBlock)) {
        updatedBlock.setAttribute('dir', dir);
        updatedBlock.style.direction = dir;
        updatedBlock.style.textAlign = dir === 'rtl' ? 'right' : 'left';
      }
    }
    emitChange();
  };

  const handleFontSizeChange = (e) => {
    const opt = FONT_SIZE_OPTIONS.find((o) => o.label === e.target.value);
    if (!opt) return;
    editorRef.current?.focus();
    document.execCommand('fontSize', false, opt.value); // inserts legacy <font size="N">…
    // …then correct every legacy <font> in the editor to the exact px the person picked
    // (several labels share one legacy bucket 1-7, e.g. "10px" and "8px" both use size=1).
    editorRef.current?.querySelectorAll(`font[size="${opt.value}"]`).forEach((el) => {
      if (!el.style.fontSize) el.style.fontSize = FONT_SIZE_PX_BY_LABEL[e.target.value];
    });
    emitChange();
  };

  const handleTextColor = (color) => exec('foreColor', color);
  const handleHighlight = (color) => {
    editorRef.current?.focus();
    // hiliteColor isn't supported in every engine; backColor is the older fallback.
    if (document.queryCommandSupported && document.queryCommandSupported('hiliteColor')) {
      document.execCommand('hiliteColor', false, color);
    } else {
      document.execCommand('backColor', false, color);
    }
    emitChange();
  };

  const insertLink = () => {
    saveSelection();
    let selectedText = '';
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0) {
      selectedText = sel.toString().trim();
    }
    const url = window.prompt('Link URL (e.g. https://example.com):', 'https://');
    if (!url || url.trim() === '' || url.trim() === 'https://') return;
    const cleanUrl = url.trim();

    editorRef.current?.focus();
    restoreSelection();

    const curSel = window.getSelection();
    if (curSel && !curSel.isCollapsed && curSel.toString().trim().length > 0) {
      document.execCommand('createLink', false, cleanUrl);
    } else {
      const label = selectedText || cleanUrl;
      const html = `<a href="${cleanUrl}" target="_blank" rel="noopener noreferrer">${label}</a>&nbsp;`;
      document.execCommand('insertHTML', false, html);
    }
    emitChange();
    updateActiveFormats();
  };

  const insertConditionalBlock = () => {
    const condition = window.prompt('Condition (e.g. "employee.salary > 5000"):', 'employee.salary > 5000');
    if (!condition) return;
    exec('insertHTML', `<div class="rte-block-marker">{{#if ${condition}}}</div><p>Content shown only when true…</p><div class="rte-block-marker">{{/if}}</div>`);
  };

  const insertLoopBlock = () => {
    const listPath = window.prompt('List field to loop over (e.g. "employee.leave_history"):', 'employee.leave_history');
    if (!listPath) return;
    exec('insertHTML', `<div class="rte-block-marker">{{#each ${listPath}}}</div><p>{{this.note}}</p><div class="rte-block-marker">{{/each}}</div>`);
  };

  const saveSelection = () => {
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0) {
      const range = sel.getRangeAt(0);
      if (editorRef.current && editorRef.current.contains(range.commonAncestorContainer)) {
        savedRangeRef.current = range.cloneRange();
      }
    }
  };

  const restoreSelection = () => {
    if (savedRangeRef.current && editorRef.current) {
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(savedRangeRef.current);
    }
  };

  const getTableElements = () => {
    let node = null;
    if (savedRangeRef.current) {
      node = savedRangeRef.current.commonAncestorContainer;
    } else {
      const sel = window.getSelection();
      if (sel && sel.rangeCount) node = sel.anchorNode;
    }
    if (!node) return null;
    if (node.nodeType === 3) node = node.parentNode;
    const td = node.closest?.('td, th');
    const tr = node.closest?.('tr');
    const table = node.closest?.('table');
    if (!table || !editorRef.current?.contains(table)) return null;
    return { table, tr, td };
  };

  const insertTable = (rows = 3, cols = 3, hasHeader = true) => {
    const numRows = Math.max(1, Math.min(50, parseInt(rows, 10) || 3));
    const numCols = Math.max(1, Math.min(20, parseInt(cols, 10) || 3));

    if (editorRef.current) {
      editorRef.current.focus();
      restoreSelection();

      const sel = window.getSelection();
      if (!sel || !sel.rangeCount || !editorRef.current.contains(sel.anchorNode)) {
        const range = document.createRange();
        range.selectNodeContents(editorRef.current);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    }

    let html = '<table style="width: 100%; border-collapse: collapse; margin: 12px 0;">';
    if (hasHeader) {
      html += '<thead><tr style="background-color: #f1f5f9;">';
      for (let c = 1; c <= numCols; c++) {
        html += `<th style="border: 1px solid #cbd5e1; padding: 8px 10px; text-align: left; font-weight: 600;">Header ${c}</th>`;
      }
      html += '</tr></thead>';
    }
    html += '<tbody>';
    const bodyRows = hasHeader ? Math.max(1, numRows - 1) : numRows;
    for (let r = 1; r <= bodyRows; r++) {
      html += '<tr>';
      for (let c = 1; c <= numCols; c++) {
        html += '<td style="border: 1px solid #cbd5e1; padding: 8px 10px;">&nbsp;</td>';
      }
      html += '</tr>';
    }
    html += '</tbody></table><p><br></p>';

    document.execCommand('insertHTML', false, html);
    emitChange();
    setShowTableMenu(false);
  };

  const handleAddRow = (below = true) => {
    const elems = getTableElements();
    if (!elems || !elems.tr) return;
    const { tr } = elems;
    const colCount = tr.cells.length;
    const newRow = document.createElement('tr');
    for (let i = 0; i < colCount; i++) {
      const td = document.createElement('td');
      td.style.border = '1px solid #cbd5e1';
      td.style.padding = '8px 10px';
      td.innerHTML = '&nbsp;';
      newRow.appendChild(td);
    }
    if (below) {
      tr.parentNode.insertBefore(newRow, tr.nextSibling);
    } else {
      tr.parentNode.insertBefore(newRow, tr);
    }
    emitChange();
    setShowTableMenu(false);
  };

  const handleAddColumn = (right = true) => {
    const elems = getTableElements();
    if (!elems || !elems.td) return;
    const { td, table } = elems;
    const colIndex = td.cellIndex;
    const rows = table.rows;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const isHead = row.parentNode?.tagName?.toLowerCase() === 'thead' || row.cells[0]?.tagName?.toLowerCase() === 'th';
      const cell = document.createElement(isHead ? 'th' : 'td');
      cell.style.border = '1px solid #cbd5e1';
      cell.style.padding = '8px 10px';
      if (isHead) {
        cell.style.backgroundColor = '#f1f5f9';
        cell.style.fontWeight = '600';
        cell.style.textAlign = 'left';
        cell.innerText = `Header`;
      } else {
        cell.innerHTML = '&nbsp;';
      }
      const targetCell = row.cells[colIndex];
      if (right) {
        row.insertBefore(cell, targetCell ? targetCell.nextSibling : null);
      } else {
        row.insertBefore(cell, targetCell);
      }
    }
    emitChange();
    setShowTableMenu(false);
  };

  const handleDeleteRow = () => {
    const elems = getTableElements();
    if (!elems || !elems.tr) return;
    const { tr, table } = elems;
    if (table.rows.length <= 1) {
      table.remove();
    } else {
      tr.remove();
    }
    emitChange();
    setShowTableMenu(false);
  };

  const handleDeleteColumn = () => {
    const elems = getTableElements();
    if (!elems || !elems.td) return;
    const { td, table } = elems;
    const colIndex = td.cellIndex;
    const rows = table.rows;
    if (rows[0].cells.length <= 1) {
      table.remove();
    } else {
      for (let i = 0; i < rows.length; i++) {
        if (rows[i].cells[colIndex]) {
          rows[i].deleteCell(colIndex);
        }
      }
    }
    emitChange();
    setShowTableMenu(false);
  };

  const handleDeleteTable = () => {
    const elems = getTableElements();
    if (!elems || !elems.table) return;
    elems.table.remove();
    emitChange();
    setShowTableMenu(false);
  };

  const insertPlaceholder = (fieldPath) => {
    if (!fieldPath) return;
    exec('insertHTML', `<span class="placeholder-token" contenteditable="false">{{${fieldPath}}}</span>&nbsp;`);
  };

  /**
   * A field whose data_type is 'json' holds a list/object (see schema.sql — e.g.
   * leave_history, salary_breakdown), not plain text. Inserting it as a bare {{token}}
   * is exactly what produces "[object Object]" garbage in generated PDFs — the renderer
   * now refuses to substitute it, but it's better to never let the author create that
   * placeholder in the first place. So instead of a bare token, dropping a JSON-typed
   * field always inserts a ready-to-edit {{#each}} loop scaffold for it.
   */
  const isListField = (field) => field?.data_type === 'json';

  const insertLoopBlockFor = (listPath) => {
    exec('insertHTML', `<div class="rte-block-marker">{{#each ${listPath}}}</div><p>{{this.note}}</p><div class="rte-block-marker">{{/each}}</div>`);
  };

  /** Routes a field (from the dropdown or a dropped chip) to the right insertion behavior. */
  const insertField = (field) => {
    if (!field) return;
    if (isListField(field)) {
      insertLoopBlockFor(field.field_path);
      return;
    }
    insertPlaceholder(field.field_path);
  };

const handleImageButtonClick = () => fileInputRef.current?.click();

const MAX_IMAGE_DIMENSION = 900;
const IMAGE_JPEG_QUALITY = 0.82;

const downscaleImage = (dataUrl) =>
  new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, MAX_IMAGE_DIMENSION / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const isPng = dataUrl.startsWith('data:image/png');
      resolve(isPng ? canvas.toDataURL('image/png') : canvas.toDataURL('image/jpeg', IMAGE_JPEG_QUALITY));
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });

const handleImageFileSelected = (e) => {
  const file = e.target.files?.[0];
  if (!file) return;

  const reader = new FileReader();
  reader.onload = async () => {
    const resized = await downscaleImage(reader.result);
    const html = `
      <span class="rte-image-wrap" contenteditable="false"
            style="display:inline-block;width:220px;resize:both;overflow:hidden;max-width:100%;border:1px dashed transparent;">
        <img src="${resized}" style="width:100%;height:100%;display:block;" alt="inserted" />
      </span>&nbsp;`;
    exec('insertHTML', html);
  };
  reader.readAsDataURL(file);
  e.target.value = '';
};

  const getSelectedImageWrap = () => {
    const selection = window.getSelection();
    let node = selection?.anchorNode;
    while (node && node.nodeType !== 1) node = node.parentNode;
    return node?.closest?.('.rte-image-wrap') || null;
  };

  const setImageAlignment = (align) => {
    const wrap = getSelectedImageWrap();
    if (!wrap) return;

    wrap.style.float = 'none';
    wrap.style.display = 'inline-block';
    wrap.style.margin = '';
    // Alignment here is always the physical left/right the author explicitly clicked
    // — never let it be silently reinterpreted by RTL/bidi direction inherited from
    // surrounding Arabic/Amharic content (documentAssembler.js sets unicode-bidi:
    // plaintext on the page for FR-014 script support, so this pins the meaning of
    // "left"/"right" regardless of what that resolves to for the text around it).
    wrap.style.direction = 'ltr';

    if (align === 'left') {
      wrap.style.float = 'left';
      wrap.style.margin = '0 12px 8px 0';
    } else if (align === 'right') {
      wrap.style.float = 'right';
      wrap.style.margin = '0 0 8px 12px';
    } else if (align === 'center') {
      wrap.style.display = 'block';
      wrap.style.margin = '8px auto';
    }
    emitChange();
  };

  const resizeSelectedImage = (factor) => {
    const wrap = getSelectedImageWrap();
    if (!wrap) return;
    const currentWidth = wrap.offsetWidth || 220;
    const newWidth = Math.max(30, Math.min(maxContentWidthPx, Math.round(currentWidth * factor)));
    wrap.style.width = `${newWidth}px`;
    wrap.style.height = 'auto';
    emitChange();
  };

  const handleDrop = (e) => {
    e.preventDefault();
    // Prefer the rich payload (carries data_type so JSON/list fields route to a loop
    // block); fall back to the plain field_path for any other drag source.
    const rawJson = e.dataTransfer.getData('application/json');
    const fieldPath = e.dataTransfer.getData('text/plain');
    if (!fieldPath) return;
    editorRef.current?.focus();

    if (rawJson) {
      try {
        insertField(JSON.parse(rawJson));
        return;
      } catch {
        // fall through to plain insertion below
      }
    }
    insertPlaceholder(fieldPath);
  };
  const handleDragOver = (e) => e.preventDefault();

  return (
    <div className="rich-text-editor">
      <div className="rte-toolbar">
        <div className="rte-group">
          <ToolBtn onClick={() => exec('undo')} title="Undo"><IconUndo /></ToolBtn>
          <ToolBtn onClick={() => exec('redo')} title="Redo"><IconRedo /></ToolBtn>
        </div>

        <span className="rte-divider" />

        <div className="rte-group">
          <select onChange={handleHeadingChange} defaultValue="P" className="rte-select rte-select-heading" title="Heading style">
            {HEADING_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
          <select onChange={handleFontFamilyChange} defaultValue="" className="rte-select rte-select-font" title="Font family">
            {FONT_FAMILY_OPTIONS.map((opt) => (
              <option key={opt.label} value={opt.value}>{opt.label}</option>
            ))}
          </select>
          <select onChange={handleFontSizeChange} defaultValue="14px" className="rte-select rte-select-size" title="Font size">
            {FONT_SIZE_OPTIONS.map((opt) => (
              <option key={opt.label} value={opt.label}>{opt.label}</option>
            ))}
          </select>
        </div>

        <span className="rte-divider" />

        <div className="rte-group">
          <ToolBtn onClick={() => exec('bold')} title="Bold (Ctrl+B)" active={activeFormats.bold}><IconBold /></ToolBtn>
          <ToolBtn onClick={() => exec('italic')} title="Italic (Ctrl+I)" active={activeFormats.italic}><IconItalic /></ToolBtn>
          <ToolBtn onClick={() => exec('underline')} title="Underline (Ctrl+U)" active={activeFormats.underline}><IconUnderline /></ToolBtn>
          <ToolBtn onClick={() => exec('strikeThrough')} title="Strikethrough" active={activeFormats.strikeThrough}><IconStrike /></ToolBtn>
          <ToolBtn onClick={() => exec('subscript')} title="Subscript" active={activeFormats.subscript}><IconSub /></ToolBtn>
          <ToolBtn onClick={() => exec('superscript')} title="Superscript" active={activeFormats.superscript}><IconSup /></ToolBtn>
        </div>

        <span className="rte-divider" />

        <div className="rte-group">
          <label className="rte-color-swatch" title="Text color">
            <span className="rte-color-swatch-icon">A</span>
            <input type="color" list="rte-text-colors" onChange={(e) => handleTextColor(e.target.value)} onMouseDown={(e) => e.stopPropagation()} defaultValue="#1a1a2e" />
            <datalist id="rte-text-colors">{TEXT_COLOR_SWATCHES.map((c) => <option key={c} value={c} />)}</datalist>
          </label>
          <label className="rte-color-swatch rte-color-swatch-highlight" title="Highlight / background color">
            <span className="rte-color-swatch-icon">▧</span>
            <input type="color" list="rte-highlight-colors" onChange={(e) => handleHighlight(e.target.value)} onMouseDown={(e) => e.stopPropagation()} defaultValue="#fef08a" />
            <datalist id="rte-highlight-colors">{HIGHLIGHT_SWATCHES.map((c) => <option key={c} value={c} />)}</datalist>
          </label>
        </div>

        <span className="rte-divider" />

        <div className="rte-group">
          <ToolBtn onClick={() => handleAlign('left')} title="Align left" active={activeFormats.justifyLeft}><IconAlignLeft /></ToolBtn>
          <ToolBtn onClick={() => handleAlign('center')} title="Align center" active={activeFormats.justifyCenter}><IconAlignCenter /></ToolBtn>
          <ToolBtn onClick={() => handleAlign('right')} title="Align right" active={activeFormats.justifyRight}><IconAlignRight /></ToolBtn>
          <ToolBtn onClick={() => handleAlign('justify')} title="Justify" active={activeFormats.justifyFull}><IconAlignJustify /></ToolBtn>
        </div>

        <span className="rte-divider" />

        <div className="rte-group">
          <ToolBtn onClick={() => handleSetDirection('ltr')} title="Left-to-Right text direction (LTR)"><IconLtr /></ToolBtn>
          <ToolBtn onClick={() => handleSetDirection('rtl')} title="Right-to-Left text direction (RTL — Arabic)"><IconRtl /></ToolBtn>
        </div>

        <span className="rte-divider" />

        <div className="rte-group">
          <ToolBtn onClick={() => exec('insertUnorderedList')} title="Bullet list" active={activeFormats.insertUnorderedList}><IconBullets /></ToolBtn>
          <ToolBtn onClick={() => exec('insertOrderedList')} title="Numbered list" active={activeFormats.insertOrderedList}><IconNumbers /></ToolBtn>
          <ToolBtn onClick={() => exec('outdent')} title="Decrease indent"><IconIndentOut /></ToolBtn>
          <ToolBtn onClick={() => exec('indent')} title="Increase indent"><IconIndentIn /></ToolBtn>
        </div>

        <span className="rte-divider" />

        <div className="rte-group" style={{ position: 'relative' }}>
          <ToolBtn onClick={insertLink} title="Insert link"><IconLink /></ToolBtn>
          <ToolBtn
            onClick={(e) => {
              e.preventDefault();
              saveSelection();
              setShowTableMenu((prev) => !prev);
            }}
            title="Insert or edit table"
            active={showTableMenu}
          >
            <IconTable />
          </ToolBtn>
          <ToolBtn onClick={() => exec('insertHorizontalRule')} title="Insert horizontal rule"><IconRule /></ToolBtn>
          <ToolBtn onClick={() => exec('removeFormat')} title="Clear formatting"><IconClear /></ToolBtn>

          {showTableMenu && (
            <div
              ref={tableMenuRef}
              style={{
                position: 'absolute',
                top: '100%',
                left: 0,
                marginTop: 6,
                zIndex: 150,
                width: 260,
                background: 'var(--bg-surface, #ffffff)',
                border: '1px solid var(--border, #cbd5e1)',
                borderRadius: 8,
                boxShadow: '0 10px 25px -5px rgba(0, 0, 0, 0.2), 0 8px 10px -6px rgba(0, 0, 0, 0.1)',
                padding: '14px',
                color: 'var(--text-primary, #1e293b)',
                fontSize: '0.85rem',
              }}
              onMouseDown={(e) => e.stopPropagation()}
            >
              {getTableElements() && (
                <div style={{ marginBottom: 12, paddingBottom: 12, borderBottom: '1px solid var(--border, #e2e8f0)' }}>
                  <div style={{ fontWeight: 600, fontSize: '0.8rem', color: 'var(--text-secondary, #64748b)', marginBottom: 8, textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                    Current Table
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                    <button type="button" className="rte-table-action-btn" onClick={() => handleAddRow(false)}>+ Row Above</button>
                    <button type="button" className="rte-table-action-btn" onClick={() => handleAddRow(true)}>+ Row Below</button>
                    <button type="button" className="rte-table-action-btn" onClick={() => handleAddColumn(false)}>+ Col Left</button>
                    <button type="button" className="rte-table-action-btn" onClick={() => handleAddColumn(true)}>+ Col Right</button>
                    <button type="button" className="rte-table-action-btn" onClick={handleDeleteRow}>Delete Row</button>
                    <button type="button" className="rte-table-action-btn" onClick={handleDeleteColumn}>Delete Col</button>
                  </div>
                  <button
                    type="button"
                    className="rte-table-action-btn rte-table-action-danger"
                    onClick={handleDeleteTable}
                    style={{ width: '100%', marginTop: 6 }}
                  >
                    Delete Table
                  </button>
                </div>
              )}

              <div style={{ fontWeight: 600, fontSize: '0.88rem', marginBottom: 10, display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <span>Insert Table</span>
                <button
                  type="button"
                  onClick={() => setShowTableMenu(false)}
                  style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: '1.1rem', lineHeight: 1, color: 'var(--text-muted, #94a3b8)' }}
                  title="Close"
                >
                  ×
                </button>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 12 }}>
                <div>
                  <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 500, color: 'var(--text-secondary, #64748b)', marginBottom: 4 }}>
                    Rows
                  </label>
                  <input
                    type="number"
                    min="1"
                    max="50"
                    value={tableRows}
                    onChange={(e) => setTableRows(e.target.value)}
                    style={{
                      width: '100%',
                      padding: '6px 8px',
                      borderRadius: 6,
                      border: '1px solid var(--border, #cbd5e1)',
                      background: 'var(--bg-base, #ffffff)',
                      color: 'var(--text-primary, #1e293b)',
                      fontSize: '0.85rem',
                      boxSizing: 'border-box',
                    }}
                  />
                </div>
                <div>
                  <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 500, color: 'var(--text-secondary, #64748b)', marginBottom: 4 }}>
                    Columns
                  </label>
                  <input
                    type="number"
                    min="1"
                    max="20"
                    value={tableCols}
                    onChange={(e) => setTableCols(e.target.value)}
                    style={{
                      width: '100%',
                      padding: '6px 8px',
                      borderRadius: 6,
                      border: '1px solid var(--border, #cbd5e1)',
                      background: 'var(--bg-base, #ffffff)',
                      color: 'var(--text-primary, #1e293b)',
                      fontSize: '0.85rem',
                      boxSizing: 'border-box',
                    }}
                  />
                </div>
              </div>

              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.82rem', marginBottom: 14, cursor: 'pointer', color: 'var(--text-primary, #1e293b)' }}>
                <input
                  type="checkbox"
                  checked={tableHeader}
                  onChange={(e) => setTableHeader(e.target.checked)}
                />
                Include Header Row
              </label>

              <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  onClick={() => setShowTableMenu(false)}
                  style={{
                    padding: '5px 12px',
                    borderRadius: 6,
                    border: '1px solid var(--border, #cbd5e1)',
                    background: 'transparent',
                    color: 'var(--text-secondary, #475569)',
                    cursor: 'pointer',
                    fontSize: '0.82rem',
                  }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => insertTable(tableRows, tableCols, tableHeader)}
                  style={{
                    padding: '5px 14px',
                    borderRadius: 6,
                    border: 'none',
                    background: 'var(--brand, #0856C3)',
                    color: '#ffffff',
                    fontWeight: 500,
                    cursor: 'pointer',
                    fontSize: '0.82rem',
                  }}
                >
                  Insert Table
                </button>
              </div>
            </div>
          )}
        </div>

        <span className="rte-divider" />

        <div className="rte-group">
          <ToolBtn onClick={insertConditionalBlock} title="Insert conditional block — shows content only when a condition is true, e.g. {{#if employee.salary > 5000}}…{{/if}}">
            <IconIf />
          </ToolBtn>
          <ToolBtn onClick={insertLoopBlock} title="Insert loop block for tabular data (e.g. salary breakdown, leave history rows) — {{#each list}}…{{/each}}">
            <IconEach />
          </ToolBtn>
        </div>

        <span className="rte-divider" />

        <div className="rte-group">
          <ToolBtn onClick={handleImageButtonClick} title="Insert image (logo / signature)"><IconImage /></ToolBtn>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            style={{ display: 'none' }}
            onChange={handleImageFileSelected}
          />
          <ToolBtn onClick={() => setImageAlignment('left')} title="Align selected image left"><IconImgLeft /></ToolBtn>
          <ToolBtn onClick={() => setImageAlignment('center')} title="Center selected image"><IconImgCenter /></ToolBtn>
          <ToolBtn onClick={() => setImageAlignment('right')} title="Align selected image right"><IconImgRight /></ToolBtn>
          <ToolBtn onClick={() => resizeSelectedImage(0.85)} title="Shrink selected image"><IconZoomOut /></ToolBtn>
          <ToolBtn onClick={() => resizeSelectedImage(1.15)} title="Enlarge selected image"><IconZoomIn /></ToolBtn>
        </div>

        <span className="rte-divider" />

        <div className="rte-group rte-group-grow">
          <select
            onChange={(e) => {
              const field = availableFields.find((f) => f.field_path === e.target.value);
              if (field) {
                insertField(field);
              } else {
                // generation_date / generation_date_gc / generation_date_ec — always
                // plain scalar auto-fields. There is no auto-filled "effective date".
                insertPlaceholder(e.target.value);
              }
              e.target.selectedIndex = 0;
            }}
            className="rte-select rte-select-placeholder"
            title={`Insert dynamic placeholder into ${region}`}
            defaultValue=""
          >
            <option value="" disabled>+ Insert placeholder</option>
            {availableFields.map((f) => (
              <option key={f.field_path} value={f.field_path}>
                {f.field_path}{isListField(f) ? ' (list — inserts a loop block)' : ''}
              </option>
            ))}
            <option value="generation_date">generation_date (auto, G.C.)</option>
            <option value="generation_date_gc">generation_date_gc (auto, G.C.)</option>
            <option value="generation_date_ec">generation_date_ec (auto, E.C.)</option>
          </select>
        </div>
      </div>

      {/* This editable area is deliberately sized/styled to BE the actual page, not a
          generic text box next to it: same width and left/right padding as the "View"
          page and the PDF (both read the same documentPageSpec.json), and the same
          font stack/text color/bidi handling as documentAssembler.js's PDF body and
          TemplateViewer.jsx's .a4-content. Before this, the editor was an unrelated
          ~100%-wide box with 14px padding and the app's UI font — so an image aligned
          "left" against that box's edges landed at a visually different spot once the
          exact same HTML was dropped into the 794px, 40px-padded, Noto-Sans-stacked
          page used for View and the PDF. Typing here now shows the same horizontal
          layout you'll get in both — left/center/right, line wrapping, and font
          rendering all measured against the identical page width. (Top/bottom padding
          stays a smaller, editor-friendly value on purpose: header/body/footer are
          edited as three separate boxes, but end up flush against each other with no
          extra vertical gap on the real page — see documentAssembler.js.)
      */}
      <div className="rte-page-viewport">
        <div className="rte-page-canvas-badge">
          <span>A4 {orientationSpec.label}</span>
          <span>{orientationSpec.dimensionsLabel}</span>
        </div>
        <div
          ref={editorRef}
          className={`rte-content rte-content-${region}`}
          style={{
            width: `${orientationSpec.pageWidthPx}px`,
            minWidth: `${orientationSpec.pageWidthPx}px`,
            minHeight: region === 'body' ? (normalizedOrientation === 'landscape' ? '200px' : '240px') : '90px',
            margin: '0 auto',
            paddingLeft: `${pageSpec.pagePaddingPx}px`,
            paddingRight: `${pageSpec.pagePaddingPx}px`,
            boxSizing: 'border-box',
            fontFamily: "'Noto Sans', 'Noto Sans Arabic', 'Noto Naskh Arabic', 'Noto Sans Ethiopic', 'Noto Sans Hebrew', 'Noto Sans Devanagari', 'Noto Sans SC', 'Noto Sans TC', 'Noto Sans JP', 'Noto Sans KR', Arial, sans-serif",
            // Editor content is always on white — it simulates a real PDF page
            // (white paper) so the author can judge colours and layout accurately.
            color: '#1a1a2e',
            unicodeBidi: 'plaintext',
            background: '#ffffff',
          }}
          contentEditable
          suppressContentEditableWarning
          onInput={() => {
            emitChange();
            updateActiveFormats();
          }}
          onBlur={emitChange}
          onKeyUp={updateActiveFormats}
          onMouseUp={updateActiveFormats}
          onClick={updateActiveFormats}
          onDrop={handleDrop}
          onDragOver={handleDragOver}
        />
      </div>
    </div>
  );
}
