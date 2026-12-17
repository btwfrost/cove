import { api } from '../../lib/api';

export type Report = Awaited<ReturnType<typeof api.operatorReports>>['reports'][number];
export type Note = Awaited<ReturnType<typeof api.operatorContact>>['messages'][number];
export type ListedServer = Awaited<ReturnType<typeof api.operatorDirectory>>['servers'][number];
export type OperatorUser = Awaited<ReturnType<typeof api.operatorUsers>>['users'][number];
export type OperatorServer = Awaited<ReturnType<typeof api.operatorServers>>['servers'][number];
export type AuditEntry = Awaited<ReturnType<typeof api.operatorAudit>>['entries'][number];
export type Numbers = Awaited<ReturnType<typeof api.adminMetrics>>;
export type AdminTab = 'reports' | 'contact' | 'servers' | 'people' | 'audit' | 'numbers';
