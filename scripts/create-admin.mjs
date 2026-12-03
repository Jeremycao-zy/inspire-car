#!/usr/bin/env node
/**
 * scripts/create-admin.mjs — 首次部署时从命令行创建第一个管理员账号。
 *
 * 用法：
 *   node scripts/create-admin.mjs <username> <password> [displayName] [role]
 *
 * role 缺省为 owner。创建成功后打印「已创建管理员 <username>（<role>）」；
 * 任何失败（参数不足、用户名非法/重名、密码过短、角色非法、文件损坏除外）
 * 都打印中文错误并以 exit 1 结束。
 */

import { createAdminAccount } from '../server/adminAccounts.mjs';

const [username, password, displayName, role] = process.argv.slice(2);

if (!username || !password) {
  console.error('用法: node scripts/create-admin.mjs <username> <password> [displayName] [role=owner]');
  process.exit(1);
}

try {
  const account = createAdminAccount({
    username,
    password,
    displayName: displayName || undefined,
    role: role || 'owner',
    createdBy: 'cli',
  });
  console.log(`已创建管理员 ${account.username}（${account.role}）`);
} catch (error) {
  console.error(`创建失败：${error && error.message ? error.message : String(error)}`);
  process.exit(1);
}
