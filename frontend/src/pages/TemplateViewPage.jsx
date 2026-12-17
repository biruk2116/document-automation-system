import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { templateService, dataSourceService, externalDbService, documentService } from '../services/templateService';
import TemplateViewer from '../components/templates/TemplateViewer';
import { formatEthiopianDateTime } from '../utils/ethiopianTime';

function BackArrowIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M11 3 4 9l7 6" />
      <path d="M4.5 9h10" />
    </svg>
  );
}

/**
 * Full-page template view — opened from the "View" button on each template card.
 * Replaces the old modal so the document is genuinely easy to read (a real A4-sized
 * preview with room to breathe), with a clear top-left way back to the card grid.
 */
export default function TemplateViewPage() {
  const { id } = useParams();
  const navigate = useNavigate();

  const [structuralData, setStructuralData] = useState(null);
  const [sampleData, setSampleData] = useState(null);
  const [viewMode, setViewMode] = useState('structure'); // 'structure' | 'sample'
  const [loading, setLoading] = useState(true);
  const [loadingSample, setLoadingSample] = useState(false);
  const [error, setError] = useState(null);
  const [sampleError, setSampleError] = useState(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    templateService.getById(id)
      .then((res) => { if (!cancelled) setStructuralData(res.data); })
      .catch((err) => { if (!cancelled) setError(err.message || 'Failed to load template.'); })
      .finally(() => { if (!cancelled) setLoading(false); });

    return () => { cancelled = true; };
  }, [id]);

  const handlePreviewWithSampleData = async () => {
    if (!structuralData?.data_source_table) return;
    setLoadingSample(true);
    setSampleError(null);
    try {
      // A template's data source is either this app's internal table, or a table on a
      // saved external connection (MongoDB/PostgreSQL/MySQL/SQLite) — see
      // TemplateForm.jsx's same branch for getFields.
      const recordsRes = structuralData.data_source_connection_id
        ? await externalDbService.getRecords(structuralData.data_source_connection_id, structuralData.data_source_table)
        : await dataSourceService.getRecords(structuralData.data_source_table);
      const firstRecord = recordsRes.data?.[0];
      if (!firstRecord) {
        setSampleError('No records found in this data source to preview with.');
        return;
      }
      const previewRes = await documentService.preview({ template_id: id, record_id: firstRecord.recordId });
      setSampleData(previewRes.data);
      setViewMode('sample');
    } catch (err) {
      setSampleError(err.message || 'Failed to generate sample preview.');
    } finally {
      setLoadingSample(false);
    }
  };

  return (
    <div className="template-view-page">
      <div className="template-view-page-topbar">
        <button type="button" className="template-view-back-btn" onClick={() => navigate('/templates')}>
          <BackArrowIcon /> Back
        </button>
      </div>

      {loading && <div className="template-list-loading">Loading template…</div>}
      {error && <p className="modal-error">{error}</p>}

      {!loading && !error && structuralData && (
        <>
          <div className="template-view-heading">
            <h1>{structuralData.name}</h1>
            <div className="template-view-heading-meta">
              <span className="template-card-category">{structuralData.category}</span>
              <span>Version {structuralData.version}</span>
              <span>
                {String(structuralData.page_orientation || 'portrait').toLowerCase() === 'landscape'
                  ? 'A4 Landscape (297 × 210 mm)'
                  : 'A4 Portrait (210 × 297 mm)'}
              </span>
              <span className={`status-badge status-${structuralData.status}`}>{structuralData.status}</span>
              <span>Updated {formatEthiopianDateTime(structuralData.updated_at)}</span>
            </div>
          </div>

          <div className="template-view-body">
            <div className="template-view-toggle">
              <button
                type="button"
                className={viewMode === 'structure' ? 'bulk-tab-active' : ''}
                onClick={() => setViewMode('structure')}
              >
                Structure
              </button>
              {structuralData.data_source_table && (
                <button
                  type="button"
                  className={viewMode === 'sample' ? 'bulk-tab-active' : ''}
                  onClick={sampleData ? () => setViewMode('sample') : handlePreviewWithSampleData}
                  disabled={loadingSample}
                >
                  {loadingSample ? 'Loading sample…' : 'Preview with Sample Data'}
                </button>
              )}
            </div>

            {sampleError && <p className="modal-error">{sampleError}</p>}

            <TemplateViewer data={viewMode === 'sample' && sampleData ? sampleData : structuralData} />
          </div>
        </>
      )}
    </div>
  );
}
