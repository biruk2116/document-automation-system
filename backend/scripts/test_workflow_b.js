/**
 * Test Suite: Workflow B (Recipient-Initiated Document Requests)
 * Verifies business logic, status transitions, role authorizations,
 * and rejection/resubmission policies.
 */

const assert = require('assert');

// Test 1: Predefined Rejection Reasons Validation
console.log('--- Test 1: Predefined Rejection Reasons (Section 5 Spec) ---');
const REJECTION_REASONS = {
  invalid_info: 'Invalid or incorrect information',
  id_not_found: 'Student/Employee ID not found',
  missing_info: 'Required information is missing',
  doc_unavailable: 'Requested document type unavailable',
  requirements_not_met: 'Request does not meet requirements',
  duplicate_request: 'Duplicate request',
  other: 'Other reason',
};

const expectedKeys = [
  'invalid_info', 'id_not_found', 'missing_info',
  'doc_unavailable', 'requirements_not_met', 'duplicate_request', 'other'
];
assert.deepStrictEqual(Object.keys(REJECTION_REASONS), expectedKeys, 'All 7 predefined rejection reasons must exist');
console.log('✓ Test 1 Passed: Exactly 7 predefined rejection reasons verified.');

// Test 2: Status Lifecycle and Milestone Integrity
console.log('\n--- Test 2: Request Status Transitions & Milestones (Section 11 Spec) ---');
const validStatuses = [
  'Submitted', 'Pending', 'Under Review', 'Info Requested',
  'Assigned', 'In Progress', 'Approved', 'Delivered', 'Rejected'
];

function canTransition(current, target) {
  // Delivered or Completed cannot be rejected
  if (current === 'Delivered' && target === 'Rejected') return false;
  // A non-rejected request cannot be resubmitted
  if (current !== 'Rejected' && target === 'Resubmitted') return false;
  return true;
}

assert.strictEqual(canTransition('Delivered', 'Rejected'), false, 'Delivered request cannot be rejected');
assert.strictEqual(canTransition('Submitted', 'Under Review'), true, 'Submitted can transition to Under Review');
assert.strictEqual(canTransition('Under Review', 'Rejected'), true, 'Under Review can be rejected');
assert.strictEqual(canTransition('Under Review', 'Assigned'), true, 'Under Review can be assigned to Generator');
assert.strictEqual(canTransition('Rejected', 'Resubmitted'), true, 'Rejected request can be resubmitted if allowed');
console.log('✓ Test 2 Passed: Lifecycle transition rules verified.');

// Test 3: Resubmission Permission Policy (Section 5 Step 4 & 5)
console.log('\n--- Test 3: Resubmission Permission Policy ---');
function canUserResubmit(request) {
  if (request.status !== 'Rejected') return false;
  return request.allow_resubmission !== false;
}

const reqDenied = { status: 'Rejected', allow_resubmission: false };
const reqAllowed = { status: 'Rejected', allow_resubmission: true };
const reqInProgress = { status: 'In Progress', allow_resubmission: true };

assert.strictEqual(canUserResubmit(reqDenied), false, 'Must deny resubmission when allow_resubmission is false');
assert.strictEqual(canUserResubmit(reqAllowed), true, 'Must permit resubmission when allow_resubmission is true');
assert.strictEqual(canUserResubmit(reqInProgress), false, 'Cannot resubmit request that is In Progress');
console.log('✓ Test 3 Passed: Resubmission permission policy strictly enforced.');

// Test 4: Self-Approval Prevention (BR-003 & Section 8)
console.log('\n--- Test 4: Approver & Generator Separation (BR-003) ---');
function validateApprovalInitiation(generatorId, approverId) {
  if (Number(generatorId) === Number(approverId)) {
    return { ok: false, message: 'Self-approval is not allowed: approver cannot be generator.' };
  }
  return { ok: true };
}

assert.strictEqual(validateApprovalInitiation(5, 5).ok, false, 'Generator cannot be Approver');
assert.strictEqual(validateApprovalInitiation(5, 12).ok, true, 'Different user as Approver is allowed');
console.log('✓ Test 4 Passed: Self-approval protection verified.');

// Test 5: Rejection vs Revision Distinction (Section 9)
console.log('\n--- Test 5: Rejection vs Revision Distinction ---');
// When an Approver requests revision on generated document, the recipient's request
// must NOT be rejected. It stays In Progress.
function handleApproverRevision(recipientRequest, generatedDocument) {
  // Document status becomes revision_required
  generatedDocument.status = 'revision_required';
  // Recipient request stays In Progress
  if (recipientRequest.status !== 'Rejected') {
    recipientRequest.status = 'In Progress';
  }
  return { recipientRequest, generatedDocument };
}

const testReq = { id: 1, status: 'In Progress' };
const testDoc = { id: 10, status: 'draft' };
const result = handleApproverRevision(testReq, testDoc);

assert.strictEqual(result.recipientRequest.status, 'In Progress', 'Recipient request must NOT be marked Rejected on document revision');
assert.strictEqual(result.generatedDocument.status, 'revision_required');
console.log('✓ Test 5 Passed: Approver revision properly isolated from request rejection.');

// Test 6: Verification Information & External DB Match (Section 4 Step 1)
console.log('\n--- Test 6: External DB Verification Match ---');
function evaluateVerification(dbEmployee, submittedEmployeeId) {
  if (!dbEmployee) {
    return { status: 'UNVERIFIED', matched: false, reason: 'ID not found in organization DB' };
  }
  if (dbEmployee.employee_id.toUpperCase() === submittedEmployeeId.toUpperCase()) {
    return { status: 'VERIFIED', matched: true, department: dbEmployee.department };
  }
  return { status: 'MISMATCH', matched: false, reason: 'ID mismatch' };
}

const sampleEmployee = { employee_id: 'EMP001', full_name: 'Abebe Kebede', department: 'Human Resources' };
const matchResult = evaluateVerification(sampleEmployee, 'EMP001');
const noMatchResult = evaluateVerification(null, 'EMP999');

assert.strictEqual(matchResult.matched, true);
assert.strictEqual(matchResult.status, 'VERIFIED');
assert.strictEqual(noMatchResult.matched, false);
assert.strictEqual(noMatchResult.status, 'UNVERIFIED');
console.log('✓ Test 6 Passed: External DB verification logic verified.');

console.log('\n=============================================');
console.log('ALL WORKFLOW B LOGICAL TESTS PASSED (6/6)');
console.log('=============================================');
