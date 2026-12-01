export type ConnectionStatus =
  | 'pairing'
  | 'connecting'
  | 'connected'
  | 'disconnected';

export interface ConnectionHealth {
  status: ConnectionStatus;
  uptime: number;
  connectedAt: string | null;
  lastDisconnect: {
    reason: string;
    code: number;
    at: string;
  } | null;
  reconnectAttempts: number;
  /** Since when a linked number has been without a connection; null when connected or unlinked */
  downSince: string | null;
  /** false: no number is linked (scan a QR to link one) */
  linked: boolean;
  account: {
    phoneNumber: string;
    name: string;
  } | null;
}
