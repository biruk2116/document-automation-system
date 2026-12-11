import { IconCheck, IconClose, IconTimeline, IconAlert } from './ActionIcons';

function formatDateTime(dtStr) {
  if (!dtStr) return null;
  try {
    const d = new Date(dtStr);
    return d.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return dtStr;
  }
}

/**
 * Simplified 5-Milestone Real-Time Progress Indicator for the Recipient Dashboard.
 * Displays ONLY the 5 major milestones with exact milestone percentages:
 *   1. Request Received    (20%)
 *   2. Document Processing (40%)
 *   3. Approval            (60%)
 *   4. Digital Signature   (80%)
 *   5. Delivery            (100%)
 */
export default function WorkflowProgressTracker({
  stages = [],
  request = null,
  compact = false,
  sseConnected = false,
}) {
  if (!stages || stages.length === 0) {
    return (
      <div
        style={{
          padding: compact ? '12px 14px' : '20px',
          textAlign: 'center',
          color: 'var(--text-secondary)',
          background: 'var(--bg-secondary)',
          borderRadius: 8,
          border: '1px solid var(--border-color)',
          fontSize: '0.82rem',
        }}
      >
        No progress updates available yet.
      </div>
    );
  }

  const activeIdx = stages.findIndex((s) => Boolean(s.active));
  const failedIdx = stages.findIndex((s) => Boolean(s.failed || s.is_rejected || s.id === 'rejection'));
  const firstPendingIdx = stages.findIndex((s) => !s.completed);

  let currentIdx = 0;
  if (failedIdx >= 0) {
    currentIdx = failedIdx;
  } else if (activeIdx >= 0) {
    currentIdx = activeIdx;
  } else if (firstPendingIdx >= 0) {
    currentIdx = firstPendingIdx;
  } else {
    currentIdx = stages.length - 1;
  }

  const currentStage = stages[currentIdx] || stages[0];
  const isRejected = Boolean(
    currentStage.failed || currentStage.is_rejected || currentStage.id === 'rejection' || request?.status === 'Rejected'
  );
  const isDeliveredAllDone = Boolean(
    !isRejected && currentStage.completed && currentIdx === stages.length - 1
  );
  const isActionReq =
    currentStage.status === 'Action Required' ||
    currentStage.status === 'Clarification Required' ||
    request?.status === 'Info Requested';
  const isClarification = currentStage.id === 'clarification' || request?.status === 'Info Requested';

  const completedStages = stages.filter((s) => Boolean(s.completed) && !s.failed);
  const lastCompleted = completedStages.length > 0 ? completedStages[completedStages.length - 1] : null;
  const completedCount = completedStages.length;

  const backendPercent = request?.workflow_progress?.progress_percent;
  const computedPercent =
    typeof backendPercent === 'number'
      ? backendPercent
      : completedCount * 20;

  let badgeText = 'In Progress';
  let accentColor = '#2563EB';
  let badgeBg = 'rgba(37, 99, 235, 0.1)';
  let badgeBorder = 'rgba(37, 99, 235, 0.25)';

  if (isRejected) {
    badgeText = currentStage.status === 'Failed' ? 'Failed' : currentStage.status === 'Action Required' ? 'Action Required' : 'Rejected';
    accentColor = '#EF4444';
    badgeBg = 'rgba(239, 68, 68, 0.1)';
    badgeBorder = 'rgba(239, 68, 68, 0.25)';
  } else if (isActionReq) {
    badgeText = 'Action Required';
    accentColor = '#F59E0B';
    badgeBg = 'rgba(245, 158, 11, 0.1)';
    badgeBorder = 'rgba(245, 158, 11, 0.25)';
  } else if (isDeliveredAllDone) {
    badgeText = 'Completed';
    accentColor = '#10B981';
    badgeBg = 'rgba(16, 185, 129, 0.1)';
    badgeBorder = 'rgba(16, 185, 129, 0.25)';
  }

  const stageTitle = currentStage.title || currentStage.label || 'Processing';
  const stageDescription = currentStage.details || currentStage.label || 'Processing your document request.';
  const formattedTimestamp = formatDateTime(currentStage.timestamp);
  const lastCompletedTimestamp = formatDateTime(lastCompleted?.timestamp);

  return (
    <div
      style={{
        background: compact ? 'var(--bg-tertiary)' : 'var(--bg-secondary)',
        border: '1px solid var(--border-color)',
        borderRadius: compact ? 8 : 10,
        padding: compact ? '14px 16px' : '18px 22px',
        boxShadow: compact ? 'none' : 'var(--shadow-sm)',
      }}
    >
      {/* Top Status Header with Actual Milestone Percentage */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 8,
          marginBottom: compact ? 10 : 12,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
          <span style={{ color: 'var(--primary)', display: 'flex', alignItems: 'center' }}>
            <IconTimeline size={15} strokeWidth={2} />
          </span>
          <span
            style={{
              fontSize: compact ? '0.78rem' : '0.88rem',
              fontWeight: 700,
              color: 'var(--text-primary)',
            }}
          >
            Document Progress
          </span>
          <span
            style={{
              fontSize: '0.74rem',
              fontWeight: 800,
              color: isRejected ? '#EF4444' : isDeliveredAllDone ? '#10B981' : '#2563EB',
            }}
          >
            {computedPercent}%
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span
            style={{
              fontSize: '0.68rem',
              fontWeight: 600,
              color: sseConnected ? '#10B981' : 'var(--text-muted)',
            }}
          >
            {sseConnected ? '● Live Sync' : '● Synced'}
          </span>
          <span
            style={{
              fontSize: '0.69rem',
              fontWeight: 700,
              padding: '2px 8px',
              borderRadius: 12,
              background: badgeBg,
              color: accentColor,
              border: `1px solid ${badgeBorder}`,
            }}
          >
            {badgeText}
          </span>
        </div>
      </div>

      {/* Slim Backend-Driven Progress Bar */}
      <div
        style={{
          width: '100%',
          height: 6,
          background: 'var(--border-color)',
          borderRadius: 999,
          overflow: 'hidden',
          marginBottom: compact ? 14 : 16,
        }}
      >
        <div
          style={{
            width: `${Math.min(100, Math.max(0, Number(computedPercent) || 0))}%`,
            height: '100%',
            background: isRejected ? '#EF4444' : isDeliveredAllDone ? '#10B981' : '#2563EB',
            borderRadius: 999,
            transition: 'width 0.3s ease',
          }}
        />
      </div>

      {/* 5 Major Milestones Horizontal Stepper */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: `repeat(${stages.length}, minmax(0, 1fr))`,
          gap: 6,
          marginBottom: compact ? 12 : 14,
          alignItems: 'start',
        }}
        aria-label="5-milestone document progress"
      >
        {stages.map((st, idx) => {
          const isStepDone = Boolean(st.completed) && !st.failed;
          const isStepFailed = Boolean(st.failed || st.is_rejected || st.id === 'rejection');
          const isStepCurrent = idx === currentIdx && !isStepDone;
          const milestonePct = st.percent || (idx + 1) * 20;

          let nodeBg = 'var(--bg-primary)';
          let nodeBorder = '2px solid var(--border-color)';
          let nodeColor = 'var(--text-muted)';
          let labelColor = 'var(--text-muted)';

          if (isStepFailed) {
            nodeBg = '#EF4444';
            nodeBorder = '2px solid #EF4444';
            nodeColor = '#ffffff';
            labelColor = '#DC2626';
          } else if (isStepDone) {
            nodeBg = '#10B981';
            nodeBorder = '2px solid #10B981';
            nodeColor = '#ffffff';
            labelColor = 'var(--text-primary)';
          } else if (isStepCurrent) {
            nodeBg = isActionReq ? '#F59E0B' : '#2563EB';
            nodeBorder = `2px solid ${isActionReq ? '#F59E0B' : '#2563EB'}`;
            nodeColor = '#ffffff';
            labelColor = isActionReq ? '#D97706' : '#2563EB';
          }

          return (
            <div
              key={st.id || idx}
              title={`${st.title} (${milestonePct}%)${st.timestamp ? ` · ${formatDateTime(st.timestamp)}` : ''}`}
              style={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                textAlign: 'center',
                gap: 4,
              }}
            >
              <div
                style={{
                  width: 24,
                  height: 24,
                  borderRadius: '50%',
                  background: nodeBg,
                  border: nodeBorder,
                  color: nodeColor,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontSize: '0.68rem',
                  fontWeight: 700,
                  boxShadow: isStepCurrent ? '0 0 0 3px rgba(37, 99, 235, 0.2)' : 'none',
                  transition: 'all 0.25s ease',
                }}
              >
                {isStepFailed ? (
                  <IconClose size={10} strokeWidth={2.5} />
                ) : isStepDone ? (
                  <IconCheck size={11} strokeWidth={2.8} />
                ) : isStepCurrent && isActionReq ? (
                  <IconAlert size={11} strokeWidth={2.4} />
                ) : isStepCurrent ? (
                  <span style={{ width: 6, height: 6, borderRadius: '50%', background: '#ffffff' }} />
                ) : (
                  <span style={{ fontSize: '0.64rem' }}>{idx + 1}</span>
                )}
              </div>
              <div
                style={{
                  fontSize: compact ? '0.68rem' : '0.73rem',
                  fontWeight: isStepCurrent || isStepDone || isStepFailed ? 700 : 500,
                  color: labelColor,
                  lineHeight: 1.2,
                }}
              >
                {st.title}
              </div>
              <div style={{ fontSize: '0.64rem', fontWeight: 600, color: 'var(--text-muted)' }}>
                {milestonePct}%
              </div>
            </div>
          );
        })}
      </div>

      {/* Current Milestone Details Box */}
      <div
        style={{
          padding: compact ? '10px 12px' : '12px 14px',
          borderRadius: 7,
          background: 'var(--bg-primary)',
          border: `1px solid ${badgeBorder}`,
          display: 'flex',
          flexDirection: 'column',
          gap: 4,
        }}
      >
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 8,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span
              style={{
                width: 8,
                height: 8,
                borderRadius: '50%',
                background: accentColor,
                flexShrink: 0,
              }}
            />
            <span
              style={{
                fontSize: compact ? '0.82rem' : '0.88rem',
                fontWeight: 800,
                color: accentColor,
              }}
            >
              {stageTitle}
            </span>
          </div>

          <span style={{ fontSize: '0.73rem', color: 'var(--text-secondary)', fontWeight: 600 }}>
            {formattedTimestamp || 'Active Now'}
          </span>
        </div>

        <div style={{ fontSize: compact ? '0.78rem' : '0.83rem', color: 'var(--text-secondary)' }}>
          {stageDescription}
        </div>

        {lastCompleted && lastCompletedTimestamp && lastCompleted.id !== currentStage.id && (
          <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: 2 }}>
            Last completed milestone: <strong style={{ color: 'var(--text-secondary)' }}>{lastCompleted.title} ({lastCompleted.percent || ''}%)</strong> · {lastCompletedTimestamp}
          </div>
        )}

        {isClarification &&
          request &&
          (request.clarification_message || request.clarification_response) && (
            <div
              style={{
                marginTop: 4,
                padding: '6px 9px',
                borderRadius: 5,
                background: 'var(--bg-secondary)',
                border: '1px solid var(--border-color)',
                fontSize: '0.77rem',
              }}
            >
              {request.clarification_message && (
                <div>
                  <strong style={{ color: '#B45309' }}>Inquiry:</strong> {request.clarification_message}
                </div>
              )}
              {request.clarification_response && (
                <div style={{ marginTop: 2 }}>
                  <strong style={{ color: '#047857' }}>Response:</strong> {request.clarification_response}
                </div>
              )}
            </div>
          )}
      </div>
    </div>
  );
}
