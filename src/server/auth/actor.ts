/**
 * The signed-in parent or teacher acting (DB-ROLE-3 Stage B): the account, and the raw token of its session. The
 * protected relationship functions of migration 0046 resolve the acting account from the token again in the
 * database, so the account id here is used only by the application's own checks and queries; the database never
 * takes an actor from the application (R-9: the audit row's actor is the session's account).
 */
export interface UserActor {
  accountId: string;
  sessionToken: string;
}
