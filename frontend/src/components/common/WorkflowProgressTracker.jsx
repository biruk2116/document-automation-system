import { IconCheck, IconClose, IconTimeline, IconAlert } from './ActionIcons';

function formatDateTime(dtStr) {
  if (!dtStr) return '—';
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
 * Compact, modern real-time workflow progress tracker.
 * Displays sequential stages, highlights current active stage,
 * and visually differentiates completed, active, and pending stages.
 */
export default function WorkflowProgressTracker({ stages = [], request = null }) {
  if (!stages || stages.length === 0) {
    return (
      <div style={{ padding: '24px 20px', textAlign: 'center', color: 'var(--text-secondary)', background: 'var(--bg-secondary)', borderRadius: 10, border: '1px solid var(--border-color)', fontSize: '0.85rem' }}>
        No workflow stages recorded.
      </div>
    );
  }

  // Find active stage index
  const activeIdx = stages.findIndex((s) => s.active);
  const activeStage = activeIdx >= 0 ? stages[activeIdx] : null;

  return (
    <div
      style={{
        background: 'var(--bg-secondary)',
        border: '1px solid var(--border-color)',
        borderRadius: 10,
        padding: '18px 22px',
        boxShadow: 'var(--shadow-sm)',
      }}
    >
      {/* Header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16, flexWrap: 'wrap', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ color: 'var(--primary)', display: 'flex', alignItems: 'center' }}>
            <IconTimeline size={16} strokeWidth={2} />
          </span>
          <h3 style={{ margin: 0, fontSize: '0.94rem', fontWeight: 700, color: 'var(--text-primary)', letterSpacing: '-0.01em' }}>
            Workflow Progress
          </h3>
        </div>

        {activeStage && (
          <span
            style={{
              fontSize: '0.72rem',
              fontWeight: 600,
              padding: '2px 8px',
              borderRadius: 12,
              background: 'rgba(37, 99, 235, 0.08)',
              color: 'var(--primary)',
              border: '1px solid rgba(37, 99, 235, 0.25)',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
            }}
          >
            <span style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--primary)' }} />
            Current: {activeStage.title}
          </span>
        )}
      </div>

      {/* Sequential Compact Steps */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
        {stages.map((st, idx) => {
          const isDone = Boolean(st.completed);
          const isActive = Boolean(st.active);
          const isRejected = Boolean(st.failed || st.is_rejected || st.id === 'rejection');
          const isClarification = st.id === 'clarification';
          const isActionReq = st.status === 'Clarification Required' || st.status === 'Action Required';
          const isLast = idx === stages.length - 1;

          // Status Badge styling
          let badgeText = isDone ? 'Completed' : isActive ? 'Current Stage' : 'Pending';
          let badgeColor = isDone ? '#10B981' : isActive ? '#2563EB' : 'var(--text-muted)';
          let badgeBg = isDone ? 'rgba(16, 185, 129, 0.1)' : isActive ? 'rgba(37, 99, 235, 0.1)' : 'var(--bg-tertiary)';
          let badgeBorder = isDone ? 'rgba(16, 185, 129, 0.25)' : isActive ? 'rgba(37, 99, 235, 0.25)' : 'var(--border-color)';

          if (isRejected) {
            badgeText = 'Rejected';
            badgeColor = '#EF4444';
            badgeBg = 'rgba(239, 68, 68, 0.1)';
            badgeBorder = 'rgba(239, 68, 68, 0.25)';
          } else if (isActionReq) {
            badgeText = 'Action Needed';
            badgeColor = '#F59E0B';
            badgeBg = 'rgba(245, 158, 11, 0.1)';
            badgeBorder = 'rgba(245, 158, 11, 0.25)';
          }

          return (
            <div key={st.id || idx} style={{ display: 'flex', alignItems: 'flex-start', position: 'relative' }}>
              {/* Left Indicator & Spine */}
              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', width: 28, flexShrink: 0, paddingTop: 6 }}>
                {/* Stage Indicator Node */}
                <div
                  style={{
                    width: 20,
                    height: 20,
                    borderRadius: '50%',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    background: isRejected
                      ? '#EF4444'
                      : isDone
                      ? '#10B981'
                      : isActive
                      ? '#2563EB'
                      : 'var(--bg-primary)',
                    border: isRejected
                      ? '2px solid #EF4444'
                      : isDone
                      ? '2px solid #10B981'
                      : isActive
                      ? '2px solid #2563EB'
                      : '2px solid var(--border-color)',
                    color: isDone || isActive || isRejected ? '#ffffff' : 'var(--text-muted)',
                    fontSize: '0.68rem',
                    fontWeight: 700,
                    boxShadow: isActive ? '0 0 0 3px rgba(37, 99, 235, 0.2)' : 'none',
                    zIndex: 2,
                  }}
                >
                  {isRejected ? (
                    <IconClose size={10} strokeWidth={2.5} />
                  ) : isDone ? (
                    <IconCheck size={11} strokeWidth={2.8} />
                  ) : isActive ? (
                    <span style={{ width: 6, height: 6, borderRadius: '50%', background: '#ffffff' }} />
                  ) : (
                    <span style={{ fontSize: '0.65rem' }}>{idx + 1}</span>
                  )}
                </div>

                {/* Connecting Spine */}
                {!isLast && (
                  <div
                    style={{
                      width: 2,
                      minHeight: 28,
                      flex: 1,
                      background: isDone ? '#10B981' : 'var(--border-color)',
                      margin: '2px 0',
                    }}
                  />
                )}
              </div>

              {/* Right Content */}
              <div
                style={{
                  flex: 1,
                  marginLeft: 10,
                  marginBottom: isLast ? 0 : 6,
                  padding: isActive ? '6px 12px' : '6px 8px',
                  borderRadius: 6,
                  background: isActive ? 'rgba(37, 99, 235, 0.04)' : 'transparent',
                  border: isActive ? '1px solid rgba(37, 99, 235, 0.2)' : '1px solid transparent',
                  opacity: !isDone && !isActive ? 0.72 : 1,
                  transition: 'background 0.15s ease, border 0.15s ease',
                }}
              >
                {/* Title, Badge & Timestamp */}
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span
                      style={{
                        fontSize: '0.85rem',
                        fontWeight: isActive ? 800 : 700,
                        color: isActive ? 'var(--primary)' : 'var(--text-primary)',
                      }}
                    >
                      {st.title || `Stage ${idx + 1}`}
                    </span>
                    <span
                      style={{
                        fontSize: '0.68rem',
                        fontWeight: 600,
                        padding: '1px 6px',
                        borderRadius: 10,
                        background: badgeBg,
                        color: badgeColor,
                        border: `1px solid ${badgeBorder}`,
                      }}
                    >
                      {badgeText}
                    </span>
                  </div>

                  <span style={{ fontSize: '0.74rem', color: 'var(--text-secondary)' }}>
                    {st.timestamp ? formatDateTime(st.timestamp) : isActive ? 'Active Now' : 'Pending'}
                  </span>
                </div>

                {/* Short Description & Responsible Person */}
                <div style={{ fontSize: '0.79rem', color: 'var(--text-secondary)', marginTop: 2 }}>
                  <span>{st.label}</span>
                  {st.responsible_person && (
                    <span style={{ color: 'var(--text-muted)' }}>
                      {' '}· {st.responsible_person}{st.role ? ` (${st.role})` : ''}
                    </span>
                  )}
                </div>

                {/* Clarification Note Snippet if applicable */}
                {isClarification && request && (request.clarification_message || request.clarification_response) && (
                  <div style={{ marginTop: 6, padding: '5px 8px', borderRadius: 4, background: 'var(--bg-primary)', border: '1px solid var(--border-color)', fontSize: '0.77rem' }}>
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
        })}
      </div>
    </div>
  );
}
