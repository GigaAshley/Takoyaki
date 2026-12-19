import { sqliteTable, text, integer, real, primaryKey } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";

// Phase 85 (D-22) — INVARIANT: any code that deletes a users row MUST call
// unlinkUserAvatar(avatarPath) first (via the shared helper from
// routes/user-avatar-storage.ts). Wired sites: delete-user-data.ts (covers
// admin-delete + OIDC-merge), users.ts DELETE /users/delete-account,
// users.ts POST /users/create rollback (Plan 03).
// OIDC-callback rollback (users.ts registerOIDCUser catch) is deliberately
// exempt per Plan 03 Task 1 Step 10 — OIDC create bypasses the D-07
// mandatoriness gate, so no avatar file is ever written on that path.
export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  username: text("username").notNull(),
  passwordHash: text("password_hash").notNull(),
  isAdmin: integer("is_admin", { mode: "boolean" }).notNull().default(false),

  isOidc: integer("is_oidc", { mode: "boolean" }).notNull().default(false),
  oidcIdentifier: text("oidc_identifier"),
  clientId: text("client_id"),
  clientSecret: text("client_secret"),
  issuerUrl: text("issuer_url"),
  authorizationUrl: text("authorization_url"),
  tokenUrl: text("token_url"),
  identifierPath: text("identifier_path"),
  namePath: text("name_path"),
  scopes: text().default("openid email profile"),

  totpSecret: text("totp_secret"),
  totpEnabled: integer("totp_enabled", { mode: "boolean" })
    .notNull()
    .default(false),
  totpBackupCodes: text("totp_backup_codes"),

  // Phase 88 slice A (D-14 housekeeping) — mxid mapping for the Matrix relay.
  // Skynet mints the whole Matrix account (via createOrUpdateUser in
  // matrix-admin-client.ts) as part of POST /users/create; the mxid is
  // populated in the same INSERT that writes the user row. New-user mxids
  // follow `@<sanitized-username>_human:<server_name>` (bijective sanitizer,
  // `_human` suffix per D-06). Legacy users (hand-made accounts on the main instance,
  // imported before slice A) have suffix-less mxids that continue to work
  // indefinitely. Nullable: OIDC users (D-12 out of scope) and legacy
  // pre-Phase-88 users may still have mxid=null. POST /users/:id/mxid
  // (user-admin-routes.ts) is untouched — kept for admin-manual mxid
  // association. DELETE /users/delete-account and deleteUserAndRelatedData
  // now deactivate the Matrix account (best-effort, D-10) when mxid is set.
  // Skynet holds no password for this account: mint password is discarded;
  // runtime access tokens come from admin loginAsUser (deferred to later
  // sub-slice per D-13). Agents' relay identifiers live on-disk in
  // ~/fleet/identities/<name>/relay.json per fleet convention (unchanged).
  mxid: text("mxid"),

  // Phase 85 (locked decision D-04) — pointer to this user's avatar image
  // file on disk under ${DATA_DIR}/user-avatars/. NOT bytes, NOT an absolute
  // path, NOT an external URL — just the filename (userId + ext) so the row
  // is enough to reconstruct the file location given DATA_DIR alone (D-05:
  // deterministic + resolvable from DATA_DIR). Nullable so pre-existing rows
  // remain valid (D-13 defers backfill until a downstream mechanism sets one
  // via PUT /users/:id/avatar per D-10). Mandatoriness on new-user creation
  // is enforced at POST /users/create per D-07, not at the schema level (D-06).
  avatarPath: text("avatar_path"),

  // agent-phone shape — E.164-formatted phone number for the agent-phone
  // capability. Nullable: users without a number cannot receive agent calls,
  // and the backend fails the request fast with a "no phone number on file"
  // response outcome. Format: leading "+", country code, digits (no spaces,
  // no dashes, no parens). Validation lives in the admin update endpoint;
  // stored as-is. No UI to set this today — admin-cookie curl only.
  phoneE164: text("phone_e164"),

  // Notifications gate — push notifications (Preferences → Notifications,
  // /push-subscriptions/*, and sendPushToUser) are off unless this is set.
  // Admins bypass it. Set via POST /users/:id/notifications-enabled (admin).
  notificationsEnabled: integer("notifications_enabled", { mode: "boolean" })
    .notNull()
    .default(false),

  // The person's own name, shown wherever the app presents them (login stays
  // the username). Null = not set yet: everything shows the username.
  // utils/person-name.ts reads and writes it.
  displayName: text("display_name"),

  // The person's time zone (IANA name), or null when it isn't known yet. It
  // follows the browser they use the app from (never plain UTC) unless they
  // pinned one in Preferences; see utils/person-time-zone.ts.
  timeZone: text("time_zone"),
  timeZonePinned: integer("time_zone_pinned", { mode: "boolean" })
    .notNull()
    .default(false),
});

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

export const sessions = sqliteTable("sessions", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  jwtToken: text("jwt_token").notNull(),
  deviceType: text("device_type").notNull(),
  deviceInfo: text("device_info").notNull(),
  createdAt: text("created_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
  expiresAt: text("expires_at").notNull(),
  lastActiveAt: text("last_active_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
  confirmedAt: text("confirmed_at"),
});

export const trustedDevices = sqliteTable("trusted_devices", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  deviceFingerprint: text("device_fingerprint").notNull(),
  deviceType: text("device_type").notNull(),
  deviceInfo: text("device_info").notNull(),
  createdAt: text("created_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
  expiresAt: text("expires_at").notNull(),
  lastUsedAt: text("last_used_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

export const hosts = sqliteTable("ssh_data", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  connectionType: text("connection_type").notNull().default("ssh"),
  name: text("name"),
  ip: text("ip").notNull(),
  port: integer("port").notNull(),
  username: text("username").notNull(),
  folder: text("folder"),
  tags: text("tags"),
  pin: integer("pin", { mode: "boolean" }).notNull().default(false),
  authType: text("auth_type").notNull(),
  forceKeyboardInteractive: text("force_keyboard_interactive"),

  password: text("password"),
  key: text("key", { length: 8192 }),
  keyPassword: text("key_password"),
  keyType: text("key_type"),
  sudoPassword: text("sudo_password"),

  autostartPassword: text("autostart_password"),
  autostartKey: text("autostart_key", { length: 8192 }),
  autostartKeyPassword: text("autostart_key_password"),

  credentialId: integer("credential_id").references(() => sshCredentials.id, { onDelete: "set null" }),
  overrideCredentialUsername: integer("override_credential_username", {
    mode: "boolean",
  }),
  enableTerminal: integer("enable_terminal", { mode: "boolean" })
    .notNull()
    .default(true),
  enableTunnel: integer("enable_tunnel", { mode: "boolean" })
    .notNull()
    .default(true),
  tunnelConnections: text("tunnel_connections"),
  jumpHosts: text("jump_hosts"),
  enableFileManager: integer("enable_file_manager", { mode: "boolean" })
    .notNull()
    .default(true),
  enableDocker: integer("enable_docker", { mode: "boolean" })
    .notNull()
    .default(false),
  showTerminalInSidebar: integer("show_terminal_in_sidebar", { mode: "boolean" })
    .notNull()
    .default(true),
  showFileManagerInSidebar: integer("show_file_manager_in_sidebar", { mode: "boolean" })
    .notNull()
    .default(false),
  showTunnelInSidebar: integer("show_tunnel_in_sidebar", { mode: "boolean" })
    .notNull()
    .default(false),
  showDockerInSidebar: integer("show_docker_in_sidebar", { mode: "boolean" })
    .notNull()
    .default(false),
  showServerStatsInSidebar: integer("show_server_stats_in_sidebar", { mode: "boolean" })
    .notNull()
    .default(false),
  defaultPath: text("default_path"),
  statsConfig: text("stats_config"),
  dockerConfig: text("docker_config"),
  terminalConfig: text("terminal_config"),
  quickActions: text("quick_actions"),
  notes: text("notes"),
  enableSsh: integer("enable_ssh", { mode: "boolean" }).notNull().default(true),
  enableRdp: integer("enable_rdp", { mode: "boolean" }).notNull().default(false),
  enableVnc: integer("enable_vnc", { mode: "boolean" }).notNull().default(false),
  enableTelnet: integer("enable_telnet", { mode: "boolean" }).notNull().default(false),

  // Phase 72 Plan 02 — opt-in flag for the fleet-substrate reconcile sweep.
  // Default false means no host is touched by the sweep unless an operator
  // (or the provisioning path for freshly-created exec VMs) flips it to true.
  runsFleetSubstrate: integer("runs_fleet_substrate", { mode: "boolean" }).notNull().default(false),

  // Physical-machine identity shared by every user's row for the same box
  // (same ip + port). Value is the id of the group's first row. Maintained by
  // SQLite triggers (machine-id-migration.ts), never written by app code.
  machineId: integer("machine_id"),

  // The machine this entry reached, known by its SSH key (host-trust/).
  // Null until Takoyaki has connected through the entry and seen the key, and
  // again after the entry is pointed at a new address. Membership (relay
  // reach, outside-service grants, instance-wide sync) goes by this, never by
  // the address grouping above. Written only by host-trust/machines.ts.
  keyMachineId: integer("key_machine_id"),

  sshPort: integer("ssh_port").default(22),
  rdpPort: integer("rdp_port").default(3389),
  vncPort: integer("vnc_port").default(5900),
  telnetPort: integer("telnet_port").default(23),

  rdpUser: text("rdp_user"),
  rdpPassword: text("rdp_password"),
  rdpDomain: text("rdp_domain"),
  rdpSecurity: text("rdp_security"),
  rdpIgnoreCert: integer("rdp_ignore_cert", { mode: "boolean" }).default(false),

  vncPassword: text("vnc_password"),
  vncUser: text("vnc_user"),

  telnetUser: text("telnet_user"),
  telnetPassword: text("telnet_password"),

  domain: text("domain"),
  security: text("security"),
  ignoreCert: integer("ignore_cert", { mode: "boolean" }).default(false),
  guacamoleConfig: text("guacamole_config"),

  useSocks5: integer("use_socks5", { mode: "boolean" }),
  socks5Host: text("socks5_host"),
  socks5Port: integer("socks5_port"),
  socks5Username: text("socks5_username"),
  socks5Password: text("socks5_password"),
  socks5ProxyChain: text("socks5_proxy_chain"),

  macAddress: text("mac_address"),
  portKnockSequence: text("port_knock_sequence"),

  hostKeyFingerprint: text("host_key_fingerprint"),
  hostKeyType: text("host_key_type"),
  hostKeyAlgorithm: text("host_key_algorithm").default("sha256"),
  hostKeyFirstSeen: text("host_key_first_seen"),
  hostKeyLastVerified: text("host_key_last_verified"),
  hostKeyChangedCount: integer("host_key_changed_count").default(0),

  createdAt: text("created_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

export const fileManagerRecent = sqliteTable("file_manager_recent", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  hostId: integer("host_id")
    .notNull()
    .references(() => hosts.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  path: text("path").notNull(),
  lastOpened: text("last_opened")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

export const fileManagerPinned = sqliteTable("file_manager_pinned", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  hostId: integer("host_id")
    .notNull()
    .references(() => hosts.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  path: text("path").notNull(),
  pinnedAt: text("pinned_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

export const fileManagerShortcuts = sqliteTable("file_manager_shortcuts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  hostId: integer("host_id")
    .notNull()
    .references(() => hosts.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  path: text("path").notNull(),
  createdAt: text("created_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

export const transferRecent = sqliteTable("transfer_recent", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  sourceHostId: integer("source_host_id")
    .notNull()
    .references(() => hosts.id, { onDelete: "cascade" }),
  destHostId: integer("dest_host_id")
    .notNull()
    .references(() => hosts.id, { onDelete: "cascade" }),
  destPath: text("dest_path").notNull(),
  destPathLabel: text("dest_path_label").notNull(),
  lastUsed: text("last_used")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

export const dismissedAlerts = sqliteTable("dismissed_alerts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  alertId: text("alert_id").notNull(),
  dismissedAt: text("dismissed_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

export const sshCredentials = sqliteTable("ssh_credentials", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  description: text("description"),
  folder: text("folder"),
  tags: text("tags"),
  authType: text("auth_type").notNull(),
  username: text("username"),
  password: text("password"),
  key: text("key", { length: 16384 }),
  privateKey: text("private_key", { length: 16384 }),
  publicKey: text("public_key", { length: 4096 }),
  keyPassword: text("key_password"),
  keyType: text("key_type"),
  detectedKeyType: text("detected_key_type"),

  certPublicKey: text("cert_public_key", { length: 8192 }),

  systemPassword: text("system_password"),
  systemKey: text("system_key", { length: 16384 }),
  systemKeyPassword: text("system_key_password"),

  usageCount: integer("usage_count").notNull().default(0),
  lastUsed: text("last_used"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

export const sshCredentialUsage = sqliteTable("ssh_credential_usage", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  credentialId: integer("credential_id")
    .notNull()
    .references(() => sshCredentials.id, { onDelete: "cascade" }),
  hostId: integer("host_id")
    .notNull()
    .references(() => hosts.id, { onDelete: "cascade" }),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  usedAt: text("used_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

export const snippets = sqliteTable("snippets", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  content: text("content").notNull(),
  description: text("description"),
  folder: text("folder"),
  order: integer("order").notNull().default(0),
  createdAt: text("created_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
  hostFilter: text("host_filter"),
});

export const snippetFolders = sqliteTable("snippet_folders", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  color: text("color"),
  icon: text("icon"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

export const c2sTunnelPresets = sqliteTable("c2s_tunnel_presets", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  config: text("config").notNull(),
  platform: text("platform"),
  computerName: text("computer_name"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

export const snippetAccess = sqliteTable("snippet_access", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  snippetId: integer("snippet_id")
    .notNull()
    .references(() => snippets.id, { onDelete: "cascade" }),

  userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
  roleId: integer("role_id").references(() => roles.id, {
    onDelete: "cascade",
  }),

  grantedBy: text("granted_by")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),

  permissionLevel: text("permission_level").notNull().default("view"),

  expiresAt: text("expires_at"),

  createdAt: text("created_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

export const sshFolders = sqliteTable("ssh_folders", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  color: text("color"),
  icon: text("icon"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

export const recentActivity = sqliteTable("recent_activity", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  type: text("type").notNull(),
  hostId: integer("host_id")
    .notNull()
    .references(() => hosts.id, { onDelete: "cascade" }),
  hostName: text("host_name"),
  timestamp: text("timestamp")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

export const commandHistory = sqliteTable("command_history", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  hostId: integer("host_id")
    .notNull()
    .references(() => hosts.id, { onDelete: "cascade" }),
  command: text("command").notNull(),
  executedAt: text("executed_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

export const networkTopology = sqliteTable("network_topology", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  topology: text("topology"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

export const dashboardPreferences = sqliteTable("dashboard_preferences", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id")
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: "cascade" }),
  layout: text("layout").notNull(),
  createdAt: text("created_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

export const hostAccess = sqliteTable("host_access", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  hostId: integer("host_id")
    .notNull()
    .references(() => hosts.id, { onDelete: "cascade" }),

  userId: text("user_id")
    .references(() => users.id, { onDelete: "cascade" }),
  roleId: integer("role_id")
    .references(() => roles.id, { onDelete: "cascade" }),

  grantedBy: text("granted_by")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),

  permissionLevel: text("permission_level")
    .notNull()
    .default("view"),

  expiresAt: text("expires_at"),

  createdAt: text("created_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
  lastAccessedAt: text("last_accessed_at"),
  accessCount: integer("access_count").notNull().default(0),
  overrideCredentialId: integer("override_credential_id").references(
    () => sshCredentials.id,
    { onDelete: "set null" },
  ),
});

export const sharedCredentials = sqliteTable("shared_credentials", {
  id: integer("id").primaryKey({ autoIncrement: true }),

  hostAccessId: integer("host_access_id")
    .notNull()
    .references(() => hostAccess.id, { onDelete: "cascade" }),

  originalCredentialId: integer("original_credential_id")
    .notNull()
    .references(() => sshCredentials.id, { onDelete: "cascade" }),

  targetUserId: text("target_user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),

  encryptedUsername: text("encrypted_username").notNull(),
  encryptedAuthType: text("encrypted_auth_type").notNull(),
  encryptedPassword: text("encrypted_password"),
  encryptedKey: text("encrypted_key", { length: 16384 }),
  encryptedKeyPassword: text("encrypted_key_password"),
  encryptedKeyType: text("encrypted_key_type"),

  createdAt: text("created_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),

  needsReEncryption: integer("needs_re_encryption", { mode: "boolean" })
    .notNull()
    .default(false),
});

export const roles = sqliteTable("roles", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull().unique(),
  displayName: text("display_name").notNull(),
  description: text("description"),

  isSystem: integer("is_system", { mode: "boolean" })
    .notNull()
    .default(false),

  permissions: text("permissions"),

  createdAt: text("created_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

export const userRoles = sqliteTable("user_roles", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  roleId: integer("role_id")
    .notNull()
    .references(() => roles.id, { onDelete: "cascade" }),

  grantedBy: text("granted_by").references(() => users.id, {
    onDelete: "set null",
  }),
  grantedAt: text("granted_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

export const auditLogs = sqliteTable("audit_logs", {
  id: integer("id").primaryKey({ autoIncrement: true }),

  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  username: text("username").notNull(),

  action: text("action").notNull(),
  resourceType: text("resource_type").notNull(),
  resourceId: text("resource_id"),
  resourceName: text("resource_name"),

  details: text("details"),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),

  success: integer("success", { mode: "boolean" }).notNull(),
  errorMessage: text("error_message"),

  timestamp: text("timestamp")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

export const sessionRecordings = sqliteTable("session_recordings", {
  id: integer("id").primaryKey({ autoIncrement: true }),

  hostId: integer("host_id")
    .notNull()
    .references(() => hosts.id, { onDelete: "cascade" }),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  accessId: integer("access_id").references(() => hostAccess.id, {
    onDelete: "set null",
  }),

  startedAt: text("started_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
  endedAt: text("ended_at"),
  duration: integer("duration"),

  commands: text("commands"),
  dangerousActions: text("dangerous_actions"),

  recordingPath: text("recording_path"),

  terminatedByOwner: integer("terminated_by_owner", { mode: "boolean" })
    .default(false),
  terminationReason: text("termination_reason"),
});

export const opksshTokens = sqliteTable("opkssh_tokens", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  hostId: integer("host_id")
    .notNull()
    .references(() => hosts.id, { onDelete: "cascade" }),

  sshCert: text("ssh_cert", { length: 8192 }).notNull(),
  privateKey: text("private_key", { length: 8192 }).notNull(),

  email: text("email"),
  sub: text("sub"),
  issuer: text("issuer"),
  audience: text("audience"),

  createdAt: text("created_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
  expiresAt: text("expires_at").notNull(),
  lastUsed: text("last_used"),
});

export const apiKeys = sqliteTable("api_keys", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  tokenHash: text("token_hash").notNull(),
  tokenPrefix: text("token_prefix").notNull(),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  expiresAt: text("expires_at"),
  lastUsedAt: text("last_used_at"),
  isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
});

// Phase 75 Plan 01 — singleton store for the @skynet-admin Matrix relay
// credentials. One row (id=1 by convention) holds the homeserver base URL,
// the admin mxid, the admin access_token, and the admin password.
//
// The `access_token` and `password` columns are FieldCrypto-encrypted at
// rest per field-crypto.ts ENCRYPTED_FIELDS["matrix_admin_creds"] — writes
// go through matrix-admin-creds-store.ts (Task 2 below), which eagerly
// encrypts before Drizzle INSERT/UPDATE, and reads round-trip through
// FieldCrypto.decryptField.
//
// This is the sole set of Matrix credentials stored in Skynet DB — the
// @skynet-admin singleton used by matrix-admin-client for every admin API
// call (createOrUpdateUser, deactivateUser, loginAsUser). Agent relay creds
// live on-disk at ~/fleet/identities/<name>/relay.json per fleet convention
// (Phase 69) — unchanged. Phase 88 slice A (D-14): human relay accounts are
// Skynet-owned — Skynet mints via admin API (createOrUpdateUser) with a
// Skynet-generated password that is discarded on the spot. Humans hold no
// credential of their own for their Matrix account. Runtime access tokens
// come from admin loginAsUser (deferred to later sub-slice per D-13). Direct
// human login to Matrix clients (Element etc.) is explicitly not supported
// (D-08 rationale). The prior claim that humans own their relay credentials
// is retired; Skynet-owned accounts are mediated entirely by this admin cred.
export const matrixAdminCreds = sqliteTable("matrix_admin_creds", {
  id: integer("id").primaryKey(),
  homeserverBase: text("homeserver_base").notNull(),
  userId: text("user_id").notNull(),
  accessToken: text("access_token").notNull(),
  password: text("password").notNull(),
  // Nullable override for the Matrix server_name used when building mxids.
  // When null (fresh install, or ingestion pre-dating the split), consumers
  // fall back to deriving server_name from the URL host of homeserverBase.
  // Split into its own column because the homeserverBase URL may need to
  // stay as an IP (for reachability from a container whose DNS can't resolve
  // the tailnet FQDN) while the server_name a Synapse deployment identifies
  // itself with is a hostname. Populated via PATCH /matrix-admin/creds/server-name.
  serverName: text("server_name"),
  // 2026-09-11: Nullable override for the host-reachable URL written into
  // per-identity relay.json's `base` field. When null, consumers fall back
  // to homeserver_base (preserves the pre-split single-URL behavior).
  //
  // Split into its own column because homeserverBase is the URL Skynet uses
  // to reach synapse from INSIDE its container — which may be a docker-internal
  // alias like `http://synapse:8008` that hosts cannot reach — while
  // relay.json is consumed by recv.sh on the identity's host, which MUST
  // receive a host-reachable URL. Populated via
  // PATCH /matrix-admin/creds/host-side-base.
  hostSideBase: text("host_side_base"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

// Phase 68: identities table dropped; identity IS the disk folder on some
// host per .planning/shapes/shape-kill-identities-table.md. The `identities`
// schema export is removed — the table no longer exists in any install.

export const messageQueueItems = sqliteTable("message_queue_items", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  hostId: integer("host_id")
    .notNull()
    .references(() => hosts.id, { onDelete: "cascade" }),
  tmuxSession: text("tmux_session"),
  body: text("body").notNull().default(""),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: text("created_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

// Patch #57: per-pane ComposeBox draft persistence. Singleton row per
// (userId, hostId, tmuxSession) — no `id` primary key column; composite
// PK is enforced by the CREATE TABLE statement in db/index.ts, not by
// Drizzle's type definition. `tmuxSession` is stored as `NOT NULL DEFAULT ''`
// at the SQL layer (SQLite treats NULL as distinct in UNIQUE / PRIMARY KEY,
// which would break the ON CONFLICT upsert path for non-tmux hosts); the
// column here mirrors messageQueueItems' `text("tmux_session")` typing for
// consistency at the ORM boundary but the route layer coalesces null → ''
// before every insert / update / select.
export const composeDrafts = sqliteTable("compose_drafts", {
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  hostId: integer("host_id")
    .notNull()
    .references(() => hosts.id, { onDelete: "cascade" }),
  tmuxSession: text("tmux_session").notNull().default(""),
  body: text("body").notNull().default(""),
  queueSlots: text("queue_slots").notNull().default("[]"),
  askPicks: text("ask_picks").notNull().default(""),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

export const userOpenTabs = sqliteTable("user_open_tabs", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  tabType: text("tab_type").notNull(),
  hostId: integer("host_id").references(() => hosts.id, { onDelete: "cascade" }),
  label: text("label").notNull(),
  tabOrder: integer("tab_order").notNull().default(0),
  backendSessionId: text("backend_session_id"),
  targetTmuxSession: text("target_tmux_session"),
  // Phase 120 D-02 + D-16 — app-leaf slug half of the (hostId, slug) tuple. Null for non-app tabs.
  appSlug: text("app_slug"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

export const userPreferences = sqliteTable("user_preferences", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  // reopenTabsOnLogin: DELETED per Phase 137 D-31 (dead fork holdover)
  theme: text("theme"),
  fontSize: text("font_size"),
  accentColor: text("accent_color"),
  language: text("language"),
  fallbackVoice: text("fallback_voice"),  // NEW per Phase 137 D-14 (nullable — null → TTS provider default voice)
  ttsPlaybackRate: real("tts_playback_rate"),  // per-user speak playback speed (nullable — null → 1.0)
  voiceModeEndOfTurn: text("voice_mode_end_of_turn"),  // hands-free voice mode turn end: "timed" | "phrase" (null → "timed")
  voiceModeSendPhrase: text("voice_mode_send_phrase"),  // spoken send phrase for "phrase" mode (null → "over")
  voiceModePauseSeconds: integer("voice_mode_pause_seconds"),  // "timed" mode silence length in whole seconds (null → 3)
  promptCacheTimer: integer("prompt_cache_timer"),  // 1 → show the task pill's prompt-cache timer (null/0 → off, the default)
  whatsNewSeen: text("whats_new_seen"),  // JSON array of seen what's-new note ids (null → not yet counted; see whats-new-state.ts)
  skillsSwitchedOff: text("skills_switched_off"),  // JSON array of the app's own skill names this person switched out of their Skills menu (null → none)
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

// Phase 85 (D-01, D-02): identity_send_log — records when user last sent a
// message from Skynet's compose surface to this identity, keyed on identity
// name only (Skynet single-tenant). Consumed by ssh-poll-orchestrator for the
// middle-zone recency signal. `lastSendAt` holds unix millis (nullable never
// at the SQL layer — a row only exists after user's first send).
export const identitySendLog = sqliteTable("identity_send_log", {
  identityName: text("identity_name").primaryKey(),
  lastSendAt: integer("last_send_at").notNull(),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

// Phase 89 Plan 01 (D-01, D-02) — relay_room_sessions: the stored side of
// Skynet's new second session-kind. Rows anchored to (user_id, room_id);
// the CREATE UNIQUE INDEX on (user_id, room_id) in db/index.ts is the
// coordinator between the observation loop and slice C's create-room flow
// (D-14 — schema is the coordinator, no cross-path logic). Reactivation on
// re-invite flips state='inactive' → 'active' on the SAME row (D-03), so
// the uniqueness constraint is UNSCOPED — do NOT add a partial-index
// predicate. The store module owns the state values (SQLite has no enum):
// `active` | `inactive`. See relay-room-sessions-store.ts. Writes must be
// paired with DatabaseSaveTrigger.forceSave("phase-89-...") per the
// crown-jewel in-memory-DB invariant.
export const relayRoomSessions = sqliteTable("relay_room_sessions", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  roomId: text("room_id").notNull(),
  roomTitle: text("room_title"),
  state: text("state").notNull(),
  lastActivityAt: text("last_activity_at"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

// Telegram notifications — each user's own bot. bot_token is encrypted with
// the system key (sends happen while the user's data key may be locked).
// DDL lives in db/index.ts.
export const telegramBots = sqliteTable("telegram_bots", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  botToken: text("bot_token").notNull(),
  botId: text("bot_id").notNull().unique(),
  botUsername: text("bot_username").notNull(),
  chatId: text("chat_id"),
  telegramName: text("telegram_name").notNull().default(""),
  titleOnly: integer("title_only").notNull().default(0),
  createdAt: text("created_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
  linkedAt: text("linked_at"),
});

// Phase 89 Plan 01 (D-16) — admin_rooms: Skynet-instance-owned internal
// ignore-list of room IDs the observation loop must skip when
// materializing (registry rooms + any future admin-purposes-only rooms).
// Populated at the moment Skynet creates each registry room (D-10).
// Small dedicated table rather than a JSON-in-settings row — easier to
// inspect for ops debugging, negligible overhead for the ~2 rows
// expected. No FK — room IDs are freestanding Matrix identifiers. See
// admin-rooms-ignore-list.ts for the store module. Writes must be paired
// with DatabaseSaveTrigger.forceSave("phase-89-...").
//
// Scope per D-16 — SINGLE-INSTANCE-PER-DB. Each Skynet instance owns its
// own DB. If Skynet is ever operated multi-tenant (one DB, multiple
// Skynet "instances"), this table needs a `skynet_instance_id` column
// added — otherwise different instances' registry-room IDs would
// collide in the same table. Phase 89 fixup L-1 (2026-09-08).
export const adminRooms = sqliteTable("admin_rooms", {
  roomId: text("room_id").primaryKey(),
  createdAt: text("created_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

// Rooms the room-admin claim pass has handled (relay-sessions/
// room-admin-claim.ts): outcome is claimed | already | empty | stranded.
export const roomAdminClaims = sqliteTable("room_admin_claims", {
  roomId: text("room_id").primaryKey(),
  outcome: text("outcome").notNull(),
  checkedAt: text("checked_at").notNull(),
});

// Relay isolation (relay-isolation/): which machine Takoyaki created each
// agent's relay account for. source: birth | initial (the admin's one-time
// placement of agents that predate isolation).
export const relayAgentMachines = sqliteTable("relay_agent_machines", {
  mxid: text("mxid").primaryKey(),
  machineId: text("machine_id").notNull(),
  identityName: text("identity_name").notNull(),
  source: text("source").notNull(),
  recordedAt: text("recorded_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

// Relay isolation: an agent name seen on a machine other than the one on
// record (or on two machines before it had one). machines = JSON array.
export const relayAgentConflicts = sqliteTable("relay_agent_conflicts", {
  mxid: text("mxid").primaryKey(),
  machines: text("machines").notNull(),
  firstSeenAt: text("first_seen_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

// Relay isolation: admin-granted openings, always two-way.
// kind: all | machine-machine | agent-agent | agent-machine.
/**
 * Host trust: one row per machine, known by its SSH host key. `pending_*` is
 * a different key the machine has shown since, waiting for an admin.
 * Store: host-trust/machines.ts.
 */
export const hostMachines = sqliteTable("host_machines", {
  id: integer("id").primaryKey(),
  keyType: text("key_type").notNull(),
  keyHex: text("key_hex").notNull().unique(),
  firstSeenAt: text("first_seen_at").notNull(),
  lastSeenAt: text("last_seen_at"),
  pendingKeyType: text("pending_key_type"),
  pendingKeyHex: text("pending_key_hex"),
  pendingSince: text("pending_since"),
  pendingEntries: text("pending_entries"),
});

export const relayOpenings = sqliteTable("relay_openings", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind").notNull(),
  a: text("a"),
  b: text("b"),
  createdBy: text("created_by"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

// Agent services — per-user secrets a service declares in `userSecrets`
// (e.g. a company-issued Zoho key). `value` is FieldCrypto ciphertext under
// the system ENCRYPTION_KEY (not the user's session key) so agents can use
// it while the user is logged out. Write-only: no route returns `value`.
// Store module: src/backend/agent-services/user-secrets/store.ts.
export const agentServiceUserSecrets = sqliteTable("agent_service_user_secrets", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  service: text("service").notNull(),
  name: text("name").notNull(),
  value: text("value").notNull(),
  updatedAt: text("updated_at").notNull(),
  /** User id of whoever last set it (the user, or an admin). */
  updatedBy: text("updated_by"),
});

/** Agent services' instance keys (ciphertext). See agent-services/admin/key-store.ts. */
export const agentServiceKeys = sqliteTable(
  "agent_service_keys",
  {
    service: text("service").notNull(),
    name: text("name").notNull(),
    value: text("value").notNull(),
    updatedAt: text("updated_at").notNull(),
    updatedBy: text("updated_by"),
  },
  (t) => ({ pk: primaryKey({ columns: [t.service, t.name] }) }),
);

/** Agent services' settings (plain values). */
export const agentServiceSettings = sqliteTable(
  "agent_service_settings",
  {
    service: text("service").notNull(),
    name: text("name").notNull(),
    value: text("value").notNull(),
    updatedAt: text("updated_at").notNull(),
    updatedBy: text("updated_by"),
  },
  (t) => ({ pk: primaryKey({ columns: [t.service, t.name] }) }),
);

/** Machines switched on for a service; no row = off. */
export const agentServiceGrants = sqliteTable(
  "agent_service_grants",
  {
    service: text("service").notNull(),
    machineId: text("machine_id").notNull(),
    updatedAt: text("updated_at").notNull(),
    updatedBy: text("updated_by"),
  },
  (t) => ({ pk: primaryKey({ columns: [t.service, t.machineId] }) }),
);

/** One row per answered agent-service request (no content). */
export const agentServiceUsage = sqliteTable("agent_service_usage", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  at: text("at").notNull(),
  service: text("service").notNull(),
  machineId: text("machine_id").notNull(),
  hostId: integer("host_id").notNull(),
  ok: integer("ok", { mode: "boolean" }).notNull(),
  code: text("code"),
  fault: integer("fault", { mode: "boolean" }).notNull().default(false),
  /** The named connection the request used (agent_service_named_connections.id), if any. */
  connectionId: integer("connection_id"),
});

/**
 * A service's named connections (e.g. postgres-query's databases): the admin
 * names each one and writes an optional note for agents. The connection
 * itself is a key in the key store, CONNECTION_<id>. Store:
 * agent-services/admin/named-connections.ts.
 */
export const agentServiceNamedConnections = sqliteTable("agent_service_named_connections", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  service: text("service").notNull(),
  name: text("name").notNull(),
  note: text("note"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
  updatedBy: text("updated_by"),
});

/**
 * Outside sends held for the person's press (agent-services/outside-sends/).
 * state: waiting | sending | sent | not_sent | refused | withdrawn. input,
 * shown and fingerprint are cleared once decided; summary is the line the
 * conversation keeps.
 */
export const agentServiceHeldSends = sqliteTable("agent_service_held_sends", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  service: text("service").notNull(),
  machineId: text("machine_id").notNull(),
  /** The agent (identity name) whose conversation shows it. */
  conversation: text("conversation").notNull(),
  asUser: text("as_user"),
  input: text("input"),
  shown: text("shown"),
  fingerprint: text("fingerprint"),
  bytes: integer("bytes").notNull().default(0),
  state: text("state").notNull(),
  summary: text("summary").notNull(),
  outcome: text("outcome"),
  agentTold: integer("agent_told", { mode: "boolean" }).notNull().default(false),
  createdAt: text("created_at").notNull(),
  decidedAt: text("decided_at"),
});

/** Which machines may use which named connection; no row = not ticked. */
export const agentServiceNamedConnectionGrants = sqliteTable(
  "agent_service_named_connection_grants",
  {
    connectionId: integer("connection_id").notNull(),
    machineId: text("machine_id").notNull(),
    updatedAt: text("updated_at").notNull(),
    updatedBy: text("updated_by"),
  },
  (t) => ({ pk: primaryKey({ columns: [t.connectionId, t.machineId] }) }),
);

/**
 * Each machine's credential for calling agent services directly. `token` is
 * ciphertext; requests are checked against `tokenHash` (or `previousHash`
 * until `previousValidUntil`). Store: agent-services/machine-credentials/store.ts.
 */
export const agentServiceMachineCredentials = sqliteTable("agent_service_machine_credentials", {
  machineId: text("machine_id").primaryKey(),
  token: text("token"),
  tokenHash: text("token_hash"),
  issuedAt: text("issued_at"),
  previousHash: text("previous_hash"),
  previousValidUntil: text("previous_valid_until"),
  revokedAt: text("revoked_at"),
  /** User id of the admin who revoked it. */
  revokedBy: text("revoked_by"),
});

/** Each person's level for a connected-account service; no row = not allowed. */
export const agentServiceAccountLevels = sqliteTable(
  "agent_service_account_levels",
  {
    userId: text("user_id").notNull(),
    service: text("service").notNull(),
    level: text("level").notNull(),
    updatedAt: text("updated_at").notNull(),
    updatedBy: text("updated_by"),
  },
  (t) => ({ pk: primaryKey({ columns: [t.userId, t.service] }) }),
);

/**
 * A person's connected account for a service (agent-services/accounts/).
 * `token` is ciphertext of the provider's refresh token, never returned by a
 * route; null once cancelled.
 */
export const agentServiceConnections = sqliteTable(
  "agent_service_connections",
  {
    userId: text("user_id").notNull(),
    service: text("service").notNull(),
    provider: text("provider").notNull(),
    appId: text("app_id").notNull(),
    /** connected | needs_reconnect | revoked */
    status: text("status").notNull(),
    token: text("token"),
    region: text("region").notNull(),
    accountsServer: text("accounts_server").notNull(),
    apiDomain: text("api_domain"),
    address: text("address"),
    accountId: text("account_id"),
    /** JSON list of the permissions the provider granted. */
    scopes: text("scopes").notNull(),
    connectedAt: text("connected_at").notNull(),
    lastUsedAt: text("last_used_at"),
    statusAt: text("status_at").notNull(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.userId, t.service] }) }),
);

/** Tokens still to be cancelled at their provider (ciphertext). */
export const agentServicePendingRevokes = sqliteTable("agent_service_pending_revokes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  provider: text("provider").notNull(),
  accountsServer: text("accounts_server").notNull(),
  token: text("token").notNull(),
  reason: text("reason").notNull(),
  createdAt: text("created_at").notNull(),
  attempts: integer("attempts").notNull().default(0),
  lastError: text("last_error"),
});
