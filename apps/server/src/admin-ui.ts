/** 管理台视图渲染与类型的兼容聚合导出入口 */
export { escapeHtml } from './admin/helpers.js';
export type {
  AdminDashboardStats,
  AdminDashboardViewModel,
  DailyActivityPoint,
} from './admin/types.js';
export { renderAdminDashboard, renderLoginPage } from './admin/ui/layout.js';
