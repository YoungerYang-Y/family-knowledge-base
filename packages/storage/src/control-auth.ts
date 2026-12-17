import type { UserRow } from './control-db.js';
import * as accountsAndCodes from './control-auth/accounts-and-codes.js';
import * as arbiterHandover from './control-auth/arbiter-handover.js';
import * as hostOps from './control-auth/host-ops.js';
import * as mfaAndRecovery from './control-auth/mfa-and-recovery.js';
import * as migrationAndDr from './control-auth/migration-and-dr.js';
import * as rateLimits from './control-auth/rate-limits.js';
import * as sessionsAndFlows from './control-auth/sessions-and-flows.js';
import type {
  AuthRateLimitPurpose,
  BrokenArbiterBindingSummary,
  ControlAuthHost,
  DisasterRecoveryCleanupResult,
  LegacyMigrationResult,
  MfaEnrollmentMode,
  MfaPendingEnrollmentRow,
  TicketReassignmentRecord,
  TrustedDeviceRow,
  WebAuthCodePurpose,
  WebAuthCodeRow,
  WebAuthFlowPurpose,
  WebAuthFlowRow,
  WebSessionRow,
} from './control-auth/types.js';

export * from './control-auth/types.js';

/** 控制库认证与 MFA 状态存储门面，将各领域职责委托至无环子模块执行。 */
export class ControlAuthStore {
  constructor(private readonly host: ControlAuthHost) {}

  countEffectiveAdmins(): number {
    return hostOps.countEffectiveAdmins(this.host);
  }

  countActiveAdmins(): number {
    return hostOps.countActiveAdmins(this.host);
  }

  isDrRestricted(): boolean {
    return accountsAndCodes.isDrRestricted(this.host);
  }

  isManagementRestricted(): boolean {
    return accountsAndCodes.isManagementRestricted(this.host);
  }

  clearBootstrapAndDrRestriction(nowIso: string): void {
    accountsAndCodes.clearBootstrapAndDrRestriction(this.host, nowIso);
  }

  ensureAuthKeyPairing(authKey: Buffer, nowIso: string, allowInitialize = true): void {
    hostOps.ensureAuthKeyPairing(this.host, authKey, nowIso, allowInitialize);
  }

  revokeAllUserWebAuthState(
    userId: string,
    nowIso: string,
    opts?: { includePendingEnrollments?: boolean; includeAuthCodes?: boolean },
  ): void {
    hostOps.revokeAllUserWebAuthState(this.host, userId, nowIso, opts);
  }

  saveUserAccountByAdmin(input: {
    userId: string;
    displayName: string;
    role: 'admin' | 'member';
    allowedWorkspaces: string[];
    l2ArbiterUserId: string;
    replacementArbiterUserId?: string;
    openWebForNewMember?: boolean;
    nowIso: string;
  }): {
    user: UserRow;
    created: boolean;
    roleChanged: boolean;
    reassignedTickets: TicketReassignmentRecord[];
  } {
    return accountsAndCodes.saveUserAccountByAdmin(this.host, input);
  }

  changeUserStatusByAdmin(
    userId: string,
    nextStatus: 'ACTIVE' | 'DISABLED',
    nowIso: string,
    opts?: { replacementArbiterUserId?: string },
  ): UserRow | null {
    return accountsAndCodes.changeUserStatusByAdmin(this.host, userId, nextStatus, nowIso, opts);
  }

  changeUserStatusWithHandoverByAdmin(
    userId: string,
    nextStatus: 'ACTIVE' | 'DISABLED',
    nowIso: string,
    opts?: { replacementArbiterUserId?: string },
  ): { user: UserRow; reassignedTickets: TicketReassignmentRecord[] } | null {
    return accountsAndCodes.changeUserStatusWithHandoverByAdmin(
      this.host,
      userId,
      nextStatus,
      nowIso,
      opts,
    );
  }

  repairMemberArbiterBinding(
    applicantUserId: string,
    newArbiterUserId: string,
  ): { user: UserRow; reassignedTickets: TicketReassignmentRecord[] } {
    return arbiterHandover.repairMemberArbiterBinding(this.host, applicantUserId, newArbiterUserId);
  }

  listBrokenArbiterBindings(): BrokenArbiterBindingSummary {
    return arbiterHandover.listBrokenArbiterBindings(this.host);
  }

  bootstrapNewPendingAdminOffline(opts: {
    userId: string;
    displayName: string;
    ttlMs?: number;
    nowIso: string;
  }): { user: UserRow; activationCode: string; expiresAt: string; codeId: string } {
    return accountsAndCodes.bootstrapNewPendingAdminOffline(this.host, opts);
  }

  issueWebAuthCode(opts: {
    userId: string;
    purpose: WebAuthCodePurpose;
    issuedBy: string;
    ttlMs?: number;
    nowIso: string;
  }): { codeId: string; rawCode: string; expiresAt: string } {
    return accountsAndCodes.issueWebAuthCode(this.host, opts);
  }

  findValidWebAuthCode(opts: {
    userId: string;
    purpose: WebAuthCodePurpose;
    rawCode: string;
    nowMs: number;
  }): WebAuthCodeRow | null {
    return accountsAndCodes.findValidWebAuthCode(this.host, opts);
  }

  consumeWebAuthCodeById(codeId: string, nowIso: string): boolean {
    return accountsAndCodes.consumeWebAuthCodeById(this.host, codeId, nowIso);
  }

  createPendingMfaEnrollment(opts: {
    userId: string;
    flowId?: string | null;
    mode: MfaEnrollmentMode;
    base32Secret: string;
    authKey: Buffer;
    ttlMs?: number;
    nowIso: string;
  }): { enrollmentId: string; expiresAt: string } {
    return mfaAndRecovery.createPendingMfaEnrollment(this.host, opts);
  }

  getActivePendingEnrollment(opts: {
    userId: string;
    enrollmentId?: string;
    flowId?: string;
    nowMs: number;
  }): MfaPendingEnrollmentRow | null {
    return mfaAndRecovery.getActivePendingEnrollment(this.host, opts);
  }

  decryptPendingEnrollmentSecret(row: MfaPendingEnrollmentRow, authKey: Buffer): string {
    return mfaAndRecovery.decryptPendingEnrollmentSecret(row, authKey);
  }

  confirmMfaEnrollment(opts: {
    enrollmentId: string;
    userId: string;
    base32Secret: string;
    matchedTimeStep: number;
    authKey: Buffer;
    nowIso: string;
  }): { bindingId: string; recoveryCodes: string[] } {
    return mfaAndRecovery.confirmMfaEnrollment(this.host, opts);
  }

  skipInitialMemberMfa(userId: string, flowId: string, nowIso: string): void {
    mfaAndRecovery.skipInitialMemberMfa(this.host, userId, flowId, nowIso);
  }

  mintRecoveryCodesForActiveBinding(userId: string, bindingId: string, nowIso: string): string[] {
    return mfaAndRecovery.mintRecoveryCodesForActiveBinding(this.host, userId, bindingId, nowIso);
  }

  countUnusedRecoveryCodes(userId: string): number {
    return mfaAndRecovery.countUnusedRecoveryCodes(this.host, userId);
  }

  consumeRecoveryCode(userId: string, rawCode: string, nowIso: string): boolean {
    return mfaAndRecovery.consumeRecoveryCode(this.host, userId, rawCode, nowIso);
  }

  isTotpTimeStepUsed(bindingId: string, timeStep: number): boolean {
    return mfaAndRecovery.isTotpTimeStepUsed(this.host, bindingId, timeStep);
  }

  consumeTotpTimeStep(
    bindingId: string,
    timeStep: number,
    userId: string,
    purpose: string,
    nowIso: string,
  ): { ok: true } | { ok: false; reused: true } {
    return mfaAndRecovery.consumeTotpTimeStep(this.host, bindingId, timeStep, userId, purpose, nowIso);
  }

  createWebAuthFlow(opts: {
    userId: string;
    purpose: WebAuthFlowPurpose;
    ttlMs?: number;
    nowIso: string;
  }): { flowId: string; rawToken: string; expiresAt: string } {
    return sessionsAndFlows.createWebAuthFlow(this.host, opts);
  }

  getValidWebAuthFlow(
    rawToken: string | null | undefined,
    expectedPurpose: WebAuthFlowPurpose | WebAuthFlowPurpose[],
    nowMs: number,
  ): WebAuthFlowRow | null {
    return sessionsAndFlows.getValidWebAuthFlow(this.host, rawToken, expectedPurpose, nowMs);
  }

  consumeWebAuthFlow(flowId: string, nowIso: string): boolean {
    return sessionsAndFlows.consumeWebAuthFlow(this.host, flowId, nowIso);
  }

  revokeUserLoginFlows(userId: string, nowIso: string): void {
    sessionsAndFlows.revokeUserLoginFlows(this.host, userId, nowIso);
  }

  createWebSession(opts: {
    userId: string;
    userAgentLabel?: string;
    nowIso: string;
  }): { sessionId: string; rawToken: string; expiresAt: string } {
    return sessionsAndFlows.createWebSession(this.host, opts);
  }

  getValidWebSession(
    rawToken: string | null | undefined,
    nowMs: number,
  ): { session: WebSessionRow; user: UserRow } | null {
    return sessionsAndFlows.getValidWebSession(this.host, rawToken, nowMs);
  }

  touchWebSession(sessionId: string, nowIso: string): void {
    sessionsAndFlows.touchWebSession(this.host, sessionId, nowIso);
  }

  listUserWebSessions(userId: string, nowMs: number): WebSessionRow[] {
    return sessionsAndFlows.listUserWebSessions(this.host, userId, nowMs);
  }

  revokeWebSession(userId: string, sessionId: string, nowIso: string): boolean {
    return sessionsAndFlows.revokeWebSession(this.host, userId, sessionId, nowIso);
  }

  revokeOtherWebSessions(userId: string, keepSessionId: string, nowIso: string): number {
    return sessionsAndFlows.revokeOtherWebSessions(this.host, userId, keepSessionId, nowIso);
  }

  createTrustedDevice(opts: {
    userId: string;
    deviceLabel?: string;
    nowIso: string;
  }): { deviceId: string; rawToken: string; expiresAt: string } {
    return sessionsAndFlows.createTrustedDevice(this.host, opts);
  }

  verifyTrustedDeviceForMember(
    userId: string,
    rawToken: string | null | undefined,
    nowMs: number,
  ): TrustedDeviceRow | null {
    return sessionsAndFlows.verifyTrustedDeviceForMember(this.host, userId, rawToken, nowMs);
  }

  listUserTrustedDevices(userId: string, nowMs: number): TrustedDeviceRow[] {
    return sessionsAndFlows.listUserTrustedDevices(this.host, userId, nowMs);
  }

  revokeTrustedDevice(userId: string, deviceId: string, nowIso: string): boolean {
    return sessionsAndFlows.revokeTrustedDevice(this.host, userId, deviceId, nowIso);
  }

  revokeTrustedDeviceByToken(userId: string, rawToken: string, nowIso: string): boolean {
    return sessionsAndFlows.revokeTrustedDeviceByToken(this.host, userId, rawToken, nowIso);
  }

  getRateLimitStatus(opts: {
    purpose: AuthRateLimitPurpose;
    accountId: string;
    verifiedNonLoopbackIp?: string | null;
    nowMs: number;
  }): { limited: boolean; bannedUntilMs: number } {
    return rateLimits.getRateLimitStatus(this.host, opts);
  }

  isRateLimited(opts: {
    purpose: AuthRateLimitPurpose;
    accountId: string;
    verifiedNonLoopbackIp?: string | null;
    nowMs: number;
  }): boolean {
    return rateLimits.isRateLimited(this.host, opts);
  }

  recordAuthFailure(opts: {
    purpose: AuthRateLimitPurpose;
    accountId: string;
    verifiedNonLoopbackIp?: string | null;
    nowMs: number;
  }): { banned: boolean; accountCount: number; bannedUntilMs: number } {
    return rateLimits.recordAuthFailure(this.host, opts);
  }

  clearAuthFailures(opts: {
    purpose: AuthRateLimitPurpose;
    accountId: string;
    verifiedNonLoopbackIp?: string | null;
  }): void {
    rateLimits.clearAuthFailures(this.host, opts);
  }

  migrateLegacyWebAuth(opts: {
    configDir: string;
    authKey: Buffer | null;
    nowIso: string;
  }): LegacyMigrationResult {
    return migrationAndDr.migrateLegacyWebAuth(this.host, opts);
  }

  prepareDisasterRecoveryControlCleanup(opts: {
    authKey: Buffer | null;
    nowIso: string;
    simulateInterruptAfterPreparing?: boolean;
  }): DisasterRecoveryCleanupResult {
    return migrationAndDr.prepareDisasterRecoveryControlCleanup(this.host, opts);
  }

  pruneExpiredWebAuthRecords(cutoffIso: string, nowMs: number): number {
    return migrationAndDr.pruneExpiredWebAuthRecords(this.host, cutoffIso, nowMs);
  }

  allowDisasterRecoveryReconfirm(userId: string): UserRow {
    return migrationAndDr.allowDisasterRecoveryReconfirm(this.host, userId);
  }
}
