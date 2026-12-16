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
const TEXT_COLOR_SWATCHES = [
  '#0f172a', '#1a1a2e', '#334155', '#64748b', '#94a3b8', '#ffffff',
  '#b91c1c', '#dc2626', '#c2410c', '#d97706', '#a16207', '#15803d',
  '#0f766e', '#0e7490', '#0856c3', '#1d4ed8', '#6d28d9', '#be185d',
];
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
  const viewportRef = useRef(null);
  const stageRef = useRef(null);
  const fileInputRef = useRef(null);
  const tableMenuRef = useRef(null);
  const colorMenuRef = useRef(null);
  const savedRangeRef = useRef(null);
  const selectedImageRef = useRef(null);
  const historyRef = useRef({ stack: [value || ''], index: 0 });
  const lastEmittedRef = useRef(null);
  const typingTimerRef = useRef(null);

  const [historyFlags, setHistoryFlags] = useState({ canUndo: false, canRedo: false });
  const [viewportWidth, setViewportWidth] = useState(0);
  const fitScale = viewportWidth > 0
    ? Math.min(1, Math.max(0.35, (viewportWidth - 24) / orientationSpec.pageWidthPx))
    : 1;
  const [imageBox, setImageBox] = useState(null);
  const [showTableMenu, setShowTableMenu] = useState(false);
  const [showColorMenu, setShowColorMenu] = useState(false);
  const [activeTextColor, setActiveTextColor] = useState('#1a1a2e');
  const [customColorHex, setCustomColorHex] = useState('#1a1a2e');
  const [activeFontSize, setActiveFontSize] = useState('14px');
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

  const rgbToHex = (rgb) => {
    if (!rgb || typeof rgb !== 'string') return '#1a1a2e';
    if (rgb.startsWith('#')) return rgb;
    const match = rgb.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
    if (!match) return '#1a1a2e';
    const toHex = (n) => Math.max(0, Math.min(255, parseInt(n, 10))).toString(16).padStart(2, '0');
    return `#${toHex(match[1])}${toHex(match[2])}${toHex(match[3])}`;
  };

  const getSelectedPlaceholderTokens = useCallback(() => {
    if (!editorRef.current) return [];
    const sel = window.getSelection();
    const range = sel && sel.rangeCount > 0 && editorRef.current.contains(sel.getRangeAt(0).commonAncestorContainer)
      ? sel.getRangeAt(0)
      : savedRangeRef.current;
    if (!range || range.collapsed) return [];

    const tokens = [];
    editorRef.current.querySelectorAll('.placeholder-token').forEach((token) => {
      try {
        if (range.intersectsNode(token)) {
          tokens.push(token);
        }
      } catch {
        // ignore detached nodes
      }
    });
    return tokens;
  }, []);

  const updateActiveFormats = useCallback(() => {
    if (!editorRef.current) return;
    try {
      const tokens = getSelectedPlaceholderTokens();
      let boldState = document.queryCommandState('bold');
      if (tokens.length > 0) {
        boldState = tokens.every((t) => {
          const fw = window.getComputedStyle(t).fontWeight;
          return fw === 'bold' || parseInt(fw, 10) >= 600 || Boolean(t.closest('b, strong'));
        });
      }

      const sel = window.getSelection();
      let anchorEl = sel && sel.rangeCount > 0 ? sel.anchorNode : null;
      if (anchorEl && anchorEl.nodeType === 3) anchorEl = anchorEl.parentNode;
      if (tokens.length > 0) anchorEl = tokens[0];

      let blockAlign = '';
      if (anchorEl && editorRef.current.contains(anchorEl)) {
        const computed = window.getComputedStyle(anchorEl);
        const px = Math.round(parseFloat(computed.fontSize) || 14);
        const matchedOpt = FONT_SIZE_OPTIONS.find((o) => parseInt(o.label, 10) === px);
        setActiveFontSize(matchedOpt ? matchedOpt.label : `${px}px`);
        setActiveTextColor(rgbToHex(computed.color));

        const block = anchorEl === editorRef.current
          ? null
          : anchorEl.closest('p, h1, h2, h3, h4, h5, h6, li, blockquote, td, th, div');
        if (block && block !== editorRef.current && editorRef.current.contains(block)) {
          const rawAlign = (block.style.textAlign || block.getAttribute('align') || window.getComputedStyle(block).textAlign || '').toLowerCase();
          const isRtl = window.getComputedStyle(block).direction === 'rtl';
          if (rawAlign === 'start') blockAlign = isRtl ? 'right' : 'left';
          else if (rawAlign === 'end') blockAlign = isRtl ? 'left' : 'right';
          else if (['left', 'center', 'right', 'justify'].includes(rawAlign)) blockAlign = rawAlign;
        }
      }

      setActiveFormats({
        bold: boldState,
        italic: document.queryCommandState('italic'),
        underline: document.queryCommandState('underline'),
        strikeThrough: document.queryCommandState('strikeThrough'),
        subscript: document.queryCommandState('subscript'),
        superscript: document.queryCommandState('superscript'),
        justifyLeft: blockAlign ? blockAlign === 'left' : document.queryCommandState('justifyLeft'),
        justifyCenter: blockAlign ? blockAlign === 'center' : document.queryCommandState('justifyCenter'),
        justifyRight: blockAlign ? blockAlign === 'right' : document.queryCommandState('justifyRight'),
        justifyFull: blockAlign ? blockAlign === 'justify' : document.queryCommandState('justifyFull'),
        insertUnorderedList: document.queryCommandState('insertUnorderedList'),
        insertOrderedList: document.queryCommandState('insertOrderedList'),
      });
    } catch {
      // ignore
    }
  }, [getSelectedPlaceholderTokens]);

  useEffect(() => {
    try {
      document.execCommand('defaultParagraphSeparator', false, 'p');
    } catch {
      // ignore
    }
  }, []);

  // Close table/color popovers when clicking outside
  useEffect(() => {
    if (!showTableMenu && !showColorMenu) return;
    const handleClickOutside = (e) => {
      if (showTableMenu && tableMenuRef.current && !tableMenuRef.current.contains(e.target)) {
        setShowTableMenu(false);
      }
      if (showColorMenu && colorMenuRef.current && !colorMenuRef.current.contains(e.target)) {
        setShowColorMenu(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [showTableMenu, showColorMenu]);

  const syncHistoryFlags = useCallback(() => {
    const { stack, index } = historyRef.current;
    setHistoryFlags({
      canUndo: index > 0,
      canRedo: index < stack.length - 1,
    });
  }, []);

  const pushHistory = useCallback((html) => {
    const clean = html || '';
    const { stack, index } = historyRef.current;
    if (stack[index] === clean) return;
    const nextStack = stack.slice(0, index + 1);
    nextStack.push(clean);
    if (nextStack.length > 120) {
      nextStack.shift();
    }
    historyRef.current = { stack: nextStack, index: nextStack.length - 1 };
    syncHistoryFlags();
  }, [syncHistoryFlags]);

  // Keep the DOM in sync when `value` changes externally (e.g. prefill on edit mode)
  useEffect(() => {
    const incoming = value || '';
    if (editorRef.current && incoming !== lastEmittedRef.current && editorRef.current.innerHTML !== incoming) {
      editorRef.current.innerHTML = incoming;
      lastEmittedRef.current = incoming;
      historyRef.current = { stack: [incoming], index: 0 };
      syncHistoryFlags();
    }
  }, [value, syncHistoryFlags]);

  useEffect(() => () => {
    if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
  }, []);

  const emitChange = useCallback((mode = 'immediate') => {
    if (!editorRef.current) return;
    const html = editorRef.current.innerHTML;
    lastEmittedRef.current = html;

    if (mode === 'debounced') {
      if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
      typingTimerRef.current = setTimeout(() => {
        pushHistory(editorRef.current ? editorRef.current.innerHTML : html);
        typingTimerRef.current = null;
      }, 280);
    } else {
      if (typingTimerRef.current) {
        clearTimeout(typingTimerRef.current);
        typingTimerRef.current = null;
      }
      pushHistory(html);
    }

    onChange(html);
  }, [onChange, pushHistory]);

  const handleUndo = useCallback(() => {
    if (!editorRef.current) return;
    if (typingTimerRef.current) {
      clearTimeout(typingTimerRef.current);
      typingTimerRef.current = null;
      pushHistory(editorRef.current.innerHTML);
    }
    const { stack, index } = historyRef.current;
    if (index <= 0) return;
    const nextIdx = index - 1;
    const targetHtml = stack[nextIdx];
    historyRef.current.index = nextIdx;
    selectedImageRef.current = null;
    setImageBox(null);
    editorRef.current.innerHTML = targetHtml;
    lastEmittedRef.current = targetHtml;
    onChange(targetHtml);
    editorRef.current.focus();
    const sel = window.getSelection();
    if (sel) {
      const range = document.createRange();
      range.selectNodeContents(editorRef.current);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
      savedRangeRef.current = range.cloneRange();
    }
    syncHistoryFlags();
    updateActiveFormats();
  }, [onChange, pushHistory, syncHistoryFlags, updateActiveFormats]);

  const handleRedo = useCallback(() => {
    if (!editorRef.current) return;
    const { stack, index } = historyRef.current;
    if (index >= stack.length - 1) return;
    const nextIdx = index + 1;
    const targetHtml = stack[nextIdx];
    historyRef.current.index = nextIdx;
    selectedImageRef.current = null;
    setImageBox(null);
    editorRef.current.innerHTML = targetHtml;
    lastEmittedRef.current = targetHtml;
    onChange(targetHtml);
    editorRef.current.focus();
    const sel = window.getSelection();
    if (sel) {
      const range = document.createRange();
      range.selectNodeContents(editorRef.current);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
      savedRangeRef.current = range.cloneRange();
    }
    syncHistoryFlags();
    updateActiveFormats();
  }, [onChange, syncHistoryFlags, updateActiveFormats]);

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
    if (!editorRef.current) return;
    if (typingTimerRef.current) {
      clearTimeout(typingTimerRef.current);
      typingTimerRef.current = null;
      pushHistory(editorRef.current.innerHTML);
    }
    editorRef.current.focus();
    restoreSelection();
    document.execCommand(command, false, arg);
    if (command === 'removeFormat') {
      getSelectedPlaceholderTokens().forEach((token) => {
        token.style.fontWeight = '';
        token.style.fontSize = '';
        token.style.color = '';
        token.style.fontFamily = '';
      });
    }
    saveSelection();
    emitChange();
    updateActiveFormats();
  };

  const getLeafBlocksInSelection = () => {
    if (!editorRef.current) return [];
    const sel = window.getSelection();
    const range = sel && sel.rangeCount > 0 ? sel.getRangeAt(0) : savedRangeRef.current;
    if (!range) return [];

    const BLOCK_SELECTOR = 'p, h1, h2, h3, h4, h5, h6, li, blockquote, td, th, div';
    const blocks = [];
    const candidates = editorRef.current.querySelectorAll(BLOCK_SELECTOR);
    candidates.forEach((el) => {
      if (el === editorRef.current) return;
      if (el.tagName === 'DIV' && el.querySelector('p, h1, h2, h3, h4, h5, h6, li, blockquote, table, div')) {
        return;
      }
      try {
        if (range.intersectsNode(el)) {
          blocks.push(el);
        }
      } catch {
        // ignore
      }
    });

    if (blocks.length === 0) {
      let node = range.commonAncestorContainer;
      if (node && node.nodeType === 3) node = node.parentNode;
      const closest = node?.closest?.(BLOCK_SELECTOR);
      if (closest && closest !== editorRef.current && editorRef.current.contains(closest)) {
        blocks.push(closest);
      }
    }
    return blocks;
  };

  const handleAlign = (alignment) => {
    if (!editorRef.current) return;
    if (typingTimerRef.current) {
      clearTimeout(typingTimerRef.current);
      typingTimerRef.current = null;
      pushHistory(editorRef.current.innerHTML);
    }
    editorRef.current.focus();
    restoreSelection();

    const selectedImgWrap = selectedImageRef.current && editorRef.current.contains(selectedImageRef.current)
      ? selectedImageRef.current
      : null;
    if (selectedImgWrap && alignment !== 'justify') {
      setImageAlignment(alignment);
      updateActiveFormats();
      return;
    }

    const cmdMap = {
      left: 'justifyLeft',
      center: 'justifyCenter',
      right: 'justifyRight',
      justify: 'justifyFull',
    };

    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0) {
      let anchor = sel.anchorNode;
      if (anchor && anchor.nodeType === 3) anchor = anchor.parentNode;
      if (anchor === editorRef.current) {
        document.execCommand('formatBlock', false, 'p');
      }
    }

    if (cmdMap[alignment]) {
      document.execCommand(cmdMap[alignment], false, null);
    }

    const blocks = getLeafBlocksInSelection();
    blocks.forEach((block) => {
      block.style.textAlign = alignment;
      block.setAttribute('align', alignment);
    });

    saveSelection();
    emitChange();
    updateActiveFormats();
    requestAnimationFrame(syncImageBox);
  };

  const handleHeadingChange = (e) => {
    exec('formatBlock', e.target.value);
    e.target.selectedIndex = 0;
  };

  const handleFontFamilyChange = (e) => {
    const fontVal = e.target.value;
    if (!fontVal || !editorRef.current) return;
    editorRef.current.focus();
    restoreSelection();
    const tokens = getSelectedPlaceholderTokens();
    const primaryName = fontVal.split(',')[0].replace(/['"]/g, '').trim();
    document.execCommand('fontName', false, primaryName);
    editorRef.current.querySelectorAll(`font[face="${primaryName}"]`).forEach((el) => {
      el.style.fontFamily = fontVal;
    });
    tokens.forEach((token) => {
      token.style.fontFamily = fontVal;
    });
    saveSelection();
    emitChange();
    updateActiveFormats();
  };

  const handleSetDirection = (dir) => {
    if (!editorRef.current) return;
    editorRef.current.focus();
    restoreSelection();
    let blocks = getLeafBlocksInSelection();
    if (blocks.length === 0) {
      document.execCommand('formatBlock', false, 'p');
      blocks = getLeafBlocksInSelection();
    }
    blocks.forEach((block) => {
      block.setAttribute('dir', dir);
      block.style.direction = dir;
      block.style.textAlign = dir === 'rtl' ? 'right' : 'left';
      block.setAttribute('align', dir === 'rtl' ? 'right' : 'left');
    });
    saveSelection();
    emitChange();
    updateActiveFormats();
  };

  const handleBold = () => {
    editorRef.current?.focus();
    restoreSelection();
    const tokens = getSelectedPlaceholderTokens();
    const sel = window.getSelection();
    const selectedText = sel ? sel.toString() : '';

    if (tokens.length > 0) {
      const targetBold = !tokens.every((t) => {
        const fw = window.getComputedStyle(t).fontWeight;
        return fw === 'bold' || parseInt(fw, 10) >= 600 || Boolean(t.closest('b, strong'));
      });
      const tokenTextSum = tokens.map((t) => t.textContent).join('').replace(/\s+/g, '');
      const selTextNorm = selectedText.replace(/\s+/g, '');
      const isOnlyPlaceholderSelection = !selTextNorm || selTextNorm === tokenTextSum;

      if (!isOnlyPlaceholderSelection) {
        document.execCommand('bold', false, null);
      }
      tokens.forEach((t) => {
        t.style.fontWeight = targetBold ? '700' : '400';
      });
      saveSelection();
      emitChange();
      updateActiveFormats();
      return;
    }

    document.execCommand('bold', false, null);
    saveSelection();
    emitChange();
    updateActiveFormats();
  };

  const handleFontSizeChange = (e) => {
    const pxSize = e.target.value;
    const opt = FONT_SIZE_OPTIONS.find((o) => o.label === pxSize);
    if (!opt || !editorRef.current) return;

    editorRef.current.focus();
    restoreSelection();

    const tokens = getSelectedPlaceholderTokens();

    // Mark existing font[size="7"] so we only rewrite nodes created by this execCommand call
    const existingSentinelFonts = new Set();
    editorRef.current.querySelectorAll('font[size="7"]').forEach((el) => {
      existingSentinelFonts.add(el);
    });

    document.execCommand('fontSize', false, '7');

    editorRef.current.querySelectorAll('font[size="7"]').forEach((el) => {
      if (existingSentinelFonts.has(el)) return;
      el.removeAttribute('size');
      el.style.fontSize = pxSize;
      // Clear nested conflicting font-size rules inside the newly sized range
      el.querySelectorAll('[style*="font-size"]').forEach((child) => {
        if (!child.classList.contains('placeholder-token')) {
          child.style.fontSize = '';
        }
      });
    });

    // Directly apply size onto any selected placeholder tokens so formatted placeholders persist 1:1 into PDFs
    tokens.forEach((token) => {
      token.style.fontSize = pxSize;
    });

    setActiveFontSize(pxSize);
    saveSelection();
    emitChange();
    updateActiveFormats();
  };

  const normalizeHexColor = (val) => {
    if (!val || typeof val !== 'string') return null;
    const trimmed = val.trim();
    if (/^#[0-9a-f]{6}$/i.test(trimmed)) return trimmed.toLowerCase();
    if (/^#[0-9a-f]{3}$/i.test(trimmed)) {
      const r = trimmed[1];
      const g = trimmed[2];
      const b = trimmed[3];
      return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
    }
    return null;
  };

  const handleTextColor = (color, closeMenu = true) => {
    const validColor = normalizeHexColor(color) || color;
    if (!validColor || !editorRef.current) return;

    editorRef.current.focus();
    restoreSelection();

    const tokens = getSelectedPlaceholderTokens();
    try {
      document.execCommand('styleWithCSS', false, true);
    } catch {
      // ignore if unsupported
    }
    document.execCommand('foreColor', false, validColor);
    try {
      document.execCommand('styleWithCSS', false, false);
    } catch {
      // ignore
    }

    // Apply explicit inline color to selected placeholder tokens as well
    tokens.forEach((token) => {
      token.style.color = validColor;
    });

    setActiveTextColor(validColor);
    setCustomColorHex(validColor);
    if (closeMenu) setShowColorMenu(false);
    saveSelection();
    emitChange();
    updateActiveFormats();
  };

  const handleHighlight = (color) => {
    editorRef.current?.focus();
    restoreSelection();
    // hiliteColor isn't supported in every engine; backColor is the older fallback.
    if (document.queryCommandSupported && document.queryCommandSupported('hiliteColor')) {
      document.execCommand('hiliteColor', false, color);
    } else {
      document.execCommand('backColor', false, color);
    }
    saveSelection();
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
    saveSelection();
    emitChange();
    updateActiveFormats();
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

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const measure = () => setViewportWidth(el.clientWidth || el.offsetWidth || 0);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const syncImageBox = useCallback(() => {
    const wrap = selectedImageRef.current;
    const stage = stageRef.current;
    if (!wrap || !stage || !editorRef.current || !editorRef.current.contains(wrap)) {
      selectedImageRef.current = null;
      setImageBox(null);
      return;
    }
    const stageRect = stage.getBoundingClientRect();
    const wrapRect = wrap.getBoundingClientRect();
    const scale = fitScale > 0 ? fitScale : 1;
    setImageBox({
      left: Math.round((wrapRect.left - stageRect.left) / scale),
      top: Math.round((wrapRect.top - stageRect.top) / scale),
      width: Math.max(1, Math.round(wrapRect.width / scale)),
      height: Math.max(1, Math.round(wrapRect.height / scale)),
    });
  }, [fitScale]);

  const selectImageWrap = useCallback((wrap) => {
    if (!wrap || !editorRef.current?.contains(wrap)) {
      selectedImageRef.current = null;
      setImageBox(null);
      return;
    }
    selectedImageRef.current = wrap;
    const sel = window.getSelection();
    if (sel) {
      const range = document.createRange();
      range.selectNode(wrap);
      sel.removeAllRanges();
      sel.addRange(range);
      savedRangeRef.current = range.cloneRange();
    }
    requestAnimationFrame(syncImageBox);
  }, [syncImageBox]);

  useEffect(() => {
    const rafId = requestAnimationFrame(syncImageBox);
    return () => cancelAnimationFrame(rafId);
  }, [value, normalizedOrientation, syncImageBox]);

  useEffect(() => {
    window.addEventListener('resize', syncImageBox);
    const handleDocMouseDown = (e) => {
      if (!selectedImageRef.current) return;
      if (e.target?.closest?.('.rte-resize-overlay')) return;
      if (e.target?.closest?.('.rte-toolbar')) return;
      const clickedWrap = e.target?.closest?.('.rte-image-wrap');
      if (!clickedWrap || !editorRef.current?.contains(clickedWrap)) {
        selectedImageRef.current = null;
        setImageBox(null);
      }
    };
    document.addEventListener('mousedown', handleDocMouseDown);
    return () => {
      window.removeEventListener('resize', syncImageBox);
      document.removeEventListener('mousedown', handleDocMouseDown);
    };
  }, [syncImageBox]);

  const getSelectedImageWrap = () => {
    if (selectedImageRef.current && editorRef.current?.contains(selectedImageRef.current)) {
      return selectedImageRef.current;
    }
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
    requestAnimationFrame(syncImageBox);
  };

  const resizeSelectedImage = (factor) => {
    const wrap = getSelectedImageWrap();
    if (!wrap) return;
    const currentWidth = wrap.offsetWidth || 220;
    const currentHeight = wrap.offsetHeight || 120;
    const newWidth = Math.max(24, Math.min(maxContentWidthPx, Math.round(currentWidth * factor)));
    const scale = newWidth / Math.max(1, currentWidth);
    wrap.style.width = `${newWidth}px`;
    wrap.style.maxHeight = '';
    if (wrap.style.height && wrap.style.height !== 'auto') {
      wrap.style.height = `${Math.max(20, Math.round(currentHeight * scale))}px`;
    } else {
      wrap.style.height = 'auto';
    }
    const img = wrap.querySelector('img');
    if (img) {
      img.style.width = '100%';
      img.style.height = wrap.style.height === 'auto' ? 'auto' : '100%';
    }
    emitChange();
    requestAnimationFrame(syncImageBox);
  };

  const resetSelectedImageRatio = () => {
    const wrap = getSelectedImageWrap();
    if (!wrap) return;
    const img = wrap.querySelector('img');
    if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
      const w = wrap.offsetWidth || 180;
      const naturalH = Math.max(20, Math.round(w * (img.naturalHeight / img.naturalWidth)));
      wrap.style.height = `${naturalH}px`;
      img.style.width = '100%';
      img.style.height = '100%';
    } else {
      wrap.style.height = 'auto';
      if (img) img.style.height = 'auto';
    }
    emitChange();
    requestAnimationFrame(syncImageBox);
  };

  const startImageResize = (direction, e) => {
    const wrap = getSelectedImageWrap();
    if (!wrap) return;
    e.preventDefault();
    e.stopPropagation();

    const startX = e.clientX;
    const startY = e.clientY;
    const scale = fitScale > 0 ? fitScale : 1;
    const rect = wrap.getBoundingClientRect();
    const startW = Math.max(24, rect.width / scale);
    const startH = Math.max(20, rect.height / scale);
    const aspectRatio = startW / Math.max(1, startH);
    const img = wrap.querySelector('img');

    const hasHoriz = direction.includes('e') || direction.includes('w');
    const hasVert = direction.includes('n') || direction.includes('s');
    const isCorner = hasHoriz && hasVert;

    const handleMove = (moveEvt) => {
      const dx = (moveEvt.clientX - startX) / scale;
      const dy = (moveEvt.clientY - startY) / scale;

      let nextW = startW;
      let nextH = startH;

      if (direction.includes('e')) nextW = startW + dx;
      else if (direction.includes('w')) nextW = startW - dx;

      if (direction.includes('s')) nextH = startH + dy;
      else if (direction.includes('n')) nextH = startH - dy;

      if (isCorner && moveEvt.shiftKey) {
        // Hold Shift while dragging any corner to preserve exact aspect ratio
        nextH = nextW / aspectRatio;
      }

      const clampedW = Math.max(24, Math.min(maxContentWidthPx, Math.round(nextW)));
      const clampedH = Math.max(20, Math.min(900, Math.round(nextH)));

      if (hasHoriz) {
        wrap.style.width = `${clampedW}px`;
      }
      if (hasVert) {
        wrap.style.maxHeight = '';
        wrap.style.height = `${clampedH}px`;
      } else if (!wrap.style.height || wrap.style.height === 'auto') {
        wrap.style.height = `${startH}px`;
      }

      if (img) {
        img.style.width = '100%';
        img.style.height = '100%';
        img.style.display = 'block';
      }
      syncImageBox();
    };

    const handleUp = () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
      window.removeEventListener('pointercancel', handleUp);
      syncImageBox();
      emitChange();
    };

    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
    window.addEventListener('pointercancel', handleUp);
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
          <ToolBtn onClick={handleUndo} title="Undo (Ctrl+Z)" disabled={!historyFlags.canUndo}><IconUndo /></ToolBtn>
          <ToolBtn onClick={handleRedo} title="Redo (Ctrl+Y)" disabled={!historyFlags.canRedo}><IconRedo /></ToolBtn>
        </div>

        <span className="rte-divider" />

        <div className="rte-group">
          <select onMouseDown={saveSelection} onChange={handleHeadingChange} defaultValue="P" className="rte-select rte-select-heading" title="Heading style">
            {HEADING_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
          <select onMouseDown={saveSelection} onChange={handleFontFamilyChange} defaultValue="" className="rte-select rte-select-font" title="Font family">
            {FONT_FAMILY_OPTIONS.map((opt) => (
              <option key={opt.label} value={opt.value}>{opt.label}</option>
            ))}
          </select>
          <select
            value={FONT_SIZE_OPTIONS.some((o) => o.label === activeFontSize) ? activeFontSize : ''}
            onMouseDown={saveSelection}
            onChange={handleFontSizeChange}
            className="rte-select rte-select-size"
            title="Font size"
          >
            {!FONT_SIZE_OPTIONS.some((o) => o.label === activeFontSize) && (
              <option value="" disabled>{activeFontSize || 'Size'}</option>
            )}
            {FONT_SIZE_OPTIONS.map((opt) => (
              <option key={opt.label} value={opt.label}>{opt.label}</option>
            ))}
          </select>
        </div>

        <span className="rte-divider" />

        <div className="rte-group">
          <ToolBtn onClick={handleBold} title="Bold (Ctrl+B)" active={activeFormats.bold}><IconBold /></ToolBtn>
          <ToolBtn onClick={() => exec('italic')} title="Italic (Ctrl+I)" active={activeFormats.italic}><IconItalic /></ToolBtn>
          <ToolBtn onClick={() => exec('underline')} title="Underline (Ctrl+U)" active={activeFormats.underline}><IconUnderline /></ToolBtn>
          <ToolBtn onClick={() => exec('strikeThrough')} title="Strikethrough" active={activeFormats.strikeThrough}><IconStrike /></ToolBtn>
          <ToolBtn onClick={() => exec('subscript')} title="Subscript" active={activeFormats.subscript}><IconSub /></ToolBtn>
          <ToolBtn onClick={() => exec('superscript')} title="Superscript" active={activeFormats.superscript}><IconSup /></ToolBtn>
        </div>

        <span className="rte-divider" />

        <div className="rte-group" style={{ position: 'relative' }} ref={colorMenuRef}>
          <div className="rte-color-split" title="Text color">
            <button
              type="button"
              className="rte-btn rte-color-apply-btn"
              onMouseDown={(e) => {
                e.preventDefault();
                saveSelection();
              }}
              onClick={() => handleTextColor(activeTextColor, false)}
              title={`Apply text color (${activeTextColor})`}
              aria-label="Apply text color"
            >
              <span className="rte-color-swatch-icon" style={{ borderBottom: `3px solid ${activeTextColor}` }}>A</span>
            </button>
            <button
              type="button"
              className={`rte-btn rte-color-caret-btn${showColorMenu ? ' rte-btn-active' : ''}`}
              onMouseDown={(e) => {
                e.preventDefault();
                saveSelection();
              }}
              onClick={() => setShowColorMenu((prev) => !prev)}
              title="Choose text color"
              aria-label="Open text color picker"
            >
              ▾
            </button>
          </div>

          {showColorMenu && (
            <div
              className="rte-color-popover"
              onMouseDown={(e) => e.stopPropagation()}
            >
              <div className="rte-color-popover-title">Text Color</div>
              <div className="rte-color-grid">
                {TEXT_COLOR_SWATCHES.map((swatch) => (
                  <button
                    key={swatch}
                    type="button"
                    className={`rte-color-chip${activeTextColor.toLowerCase() === swatch.toLowerCase() ? ' is-selected' : ''}`}
                    style={{ backgroundColor: swatch }}
                    title={swatch}
                    aria-label={`Color ${swatch}`}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => handleTextColor(swatch, true)}
                  />
                ))}
              </div>
              <div className="rte-color-custom-row">
                <input
                  type="color"
                  className="rte-color-native-input"
                  value={normalizeHexColor(customColorHex) || '#1a1a2e'}
                  onChange={(e) => {
                    setCustomColorHex(e.target.value);
                    handleTextColor(e.target.value, false);
                  }}
                  title="Pick any custom font color"
                  aria-label="Custom color picker"
                />
                <input
                  type="text"
                  className="rte-color-hex-input"
                  value={customColorHex}
                  onChange={(e) => setCustomColorHex(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      const hex = normalizeHexColor(customColorHex);
                      if (hex) handleTextColor(hex, true);
                    }
                  }}
                  placeholder="#1a1a2e"
                  aria-label="Hex color code"
                />
                <button
                  type="button"
                  className="rte-table-action-btn"
                  onClick={() => {
                    const hex = normalizeHexColor(customColorHex);
                    if (hex) handleTextColor(hex, true);
                  }}
                >
                  Apply
                </button>
              </div>
              <button
                type="button"
                className="rte-color-reset-btn"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => handleTextColor('#1a1a2e', true)}
              >
                Reset to default (#1a1a2e)
              </button>
            </div>
          )}

          <label
            className="rte-color-swatch rte-color-swatch-highlight"
            title="Highlight / background color"
            onMouseDown={saveSelection}
          >
            <span className="rte-color-swatch-icon">▧</span>
            <input type="color" list="rte-highlight-colors" onChange={(e) => handleHighlight(e.target.value)} defaultValue="#fef08a" />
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
      <div className="rte-page-viewport" ref={viewportRef}>
        <div>
          <div className="rte-page-canvas-badge">
            <span>A4 {orientationSpec.label}</span>
            <span>{orientationSpec.dimensionsLabel}</span>
          </div>
        </div>
        <div
          className="rte-page-stage"
          ref={stageRef}
          style={{
            width: `${orientationSpec.pageWidthPx}px`,
            zoom: `${Math.round(fitScale * 1000) / 10}%`,
          }}
        >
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
              saveSelection();
              emitChange('debounced');
              updateActiveFormats();
              requestAnimationFrame(syncImageBox);
            }}
            onBlur={() => emitChange('immediate')}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && selectedImageRef.current) {
                selectedImageRef.current = null;
                setImageBox(null);
              }
              if ((e.ctrlKey || e.metaKey) && !e.altKey) {
                const k = e.key.toLowerCase();
                if (k === 'z' && !e.shiftKey) {
                  e.preventDefault();
                  handleUndo();
                  return;
                }
                if (k === 'y' || (k === 'z' && e.shiftKey)) {
                  e.preventDefault();
                  handleRedo();
                  return;
                }
                if (k === 'b' && getSelectedPlaceholderTokens().length > 0) {
                  e.preventDefault();
                  handleBold();
                }
              }
            }}
            onKeyUp={() => {
              saveSelection();
              updateActiveFormats();
              requestAnimationFrame(syncImageBox);
            }}
            onMouseUp={() => {
              saveSelection();
              updateActiveFormats();
            }}
            onClick={(e) => {
              const imgWrap = e.target?.closest?.('.rte-image-wrap');
              if (imgWrap && editorRef.current?.contains(imgWrap)) {
                selectImageWrap(imgWrap);
                updateActiveFormats();
                return;
              }
              selectedImageRef.current = null;
              setImageBox(null);

              const token = e.target?.closest?.('.placeholder-token');
              if (token && editorRef.current?.contains(token)) {
                const sel = window.getSelection();
                const range = document.createRange();
                range.selectNode(token);
                sel.removeAllRanges();
                sel.addRange(range);
                savedRangeRef.current = range.cloneRange();
              } else {
                saveSelection();
              }
              updateActiveFormats();
            }}
            onDrop={handleDrop}
            onDragOver={handleDragOver}
          />

          {imageBox && (
            <div
              className="rte-resize-overlay"
              style={{
                left: `${imageBox.left}px`,
                top: `${imageBox.top}px`,
                width: `${imageBox.width}px`,
                height: `${imageBox.height}px`,
              }}
              contentEditable={false}
              aria-label="Resize selected logo or signature"
            >
              {['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'].map((dir) => (
                <button
                  key={dir}
                  type="button"
                  className={`rte-resize-handle rte-resize-handle-${dir}`}
                  onPointerDown={(e) => startImageResize(dir, e)}
                  title="Drag to resize (hold Shift on corners to lock ratio)"
                  aria-label={`Resize ${dir}`}
                />
              ))}
              <div className="rte-resize-hud" onMouseDown={(e) => e.preventDefault()}>
                <span>{imageBox.width} × {imageBox.height}px</span>
                <button
                  type="button"
                  className="rte-resize-hud-btn"
                  onClick={resetSelectedImageRatio}
                  title="Restore natural aspect ratio"
                >
                  Fit Ratio
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
