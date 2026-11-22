import router from '../src/routes/maintenanceRoutes.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

console.log('=== PROGRAMMATIC ROUTE INSPECTION VIA ROUTER.STACK ===');

// Layer 0 is router.use(authenticate)
const middlewareLayers = router.stack.filter(layer => !layer.route);
const routeLayers = router.stack.filter(layer => layer.route);

console.log(`Total layer count in router.stack: ${router.stack.length}`);
console.log(`Middleware layers (no layer.route): ${middlewareLayers.length}`);
console.log(`Route layers with layer.route: ${routeLayers.length}`);

// Read source file directly
const sourcePath = path.resolve(__dirname, '../src/routes/maintenanceRoutes.js');
const sourceLines = fs.readFileSync(sourcePath, 'utf8').split('\n');

const parsedRoutes = [];
sourceLines.forEach((line, lineNum) => {
  const trimmed = line.trim();
  const match = trimmed.match(/^router\.(get|post|put|delete|patch)\(\s*['"]([^'"]+)['"]\s*,\s*(.*maintenanceController\.([a-zA-Z0-9_]+))\s*\);?/);
  if (match) {
    const [_, method, routePath, middlewareAndController, controllerFunc] = match;
    const hasAuthorize = trimmed.includes('authorize(');
    const hasUpload = trimmed.includes('upload.');
    parsedRoutes.push({
      line: lineNum + 1,
      method: method.toUpperCase(),
      path: routePath,
      controller: controllerFunc,
      hasAuthorize,
      hasUpload,
      raw: trimmed
    });
  }
});

console.log(`\n=== METRICS SUMMARY (server/src/routes/maintenanceRoutes.js) ===`);
console.log(`1. Total route registrations: ${parsedRoutes.length}`);

// Unique HTTP method + path combinations
const uniqueMethodPath = new Set(parsedRoutes.map(r => `${r.method} ${r.path}`));
console.log(`2. Unique HTTP method + path combinations: ${uniqueMethodPath.size}`);

// Unique path strings irrespective of HTTP method
const uniquePaths = new Set(parsedRoutes.map(r => r.path));
console.log(`3. Unique path strings irrespective of HTTP method: ${uniquePaths.size}`);

// Unique controller functions
const uniqueControllers = new Set(parsedRoutes.map(r => r.controller));
console.log(`4. Unique controller functions: ${uniqueControllers.size}`);

// Controllers used by multiple routes (aliases)
const controllerUsage = {};
parsedRoutes.forEach(r => {
  if (!controllerUsage[r.controller]) controllerUsage[r.controller] = [];
  controllerUsage[r.controller].push(`${r.method} ${r.path} (line ${r.line})`);
});

const aliasControllers = {};
for (const [ctrl, rList] of Object.entries(controllerUsage)) {
  if (rList.length > 1) {
    aliasControllers[ctrl] = rList;
  }
}

console.log(`5. Controller functions shared across multiple routes (aliases/multi-route): ${Object.keys(aliasControllers).length}`);
for (const [ctrl, rList] of Object.entries(aliasControllers)) {
  console.log(`   - Controller '${ctrl}' (${rList.length} routes):`);
  rList.forEach(r => console.log(`       * ${r}`));
}

console.log('\n=== DETAILED ROUTE REGISTRATION TABLE (1 to 38) ===');
parsedRoutes.forEach((r, idx) => {
  const mw = [];
  if (r.hasUpload) mw.push('multer');
  if (r.hasAuthorize) mw.push('authorize(manager, admin)');
  const mwStr = mw.length > 0 ? ` [${mw.join(' + ')}]` : '';
  console.log(`${(idx + 1).toString().padStart(2, '0')}. Line ${r.line.toString().padStart(2)}: ${r.method.padEnd(6)} ${r.path.padEnd(25)} -> maintenanceController.${r.controller.padEnd(26)}${mwStr}`);
});

console.log('\n=== UNIQUE PATH STRINGS LIST (32 paths) ===');
Array.from(uniquePaths).sort().forEach((p, idx) => {
  const methods = parsedRoutes.filter(r => r.path === p).map(r => r.method);
  console.log(`   ${(idx + 1).toString().padStart(2, '0')}. ${p.padEnd(25)} [${methods.join(', ')}]`);
});

console.log('\n=== UNIQUE CONTROLLER FUNCTIONS LIST (35 functions) ===');
Array.from(uniqueControllers).sort().forEach((c, idx) => {
  console.log(`   ${(idx + 1).toString().padStart(2, '0')}. ${c}`);
});
