import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
  resolve: {
    alias: {
      '@group-agent/core': path.resolve(__dirname, 'packages/core/src/index.ts'),
      '@group-agent/memory': path.resolve(__dirname, 'packages/memory/src/index.ts'),
      '@group-agent/governance': path.resolve(__dirname, 'packages/governance/src/index.ts'),
      '@group-agent/tools': path.resolve(__dirname, 'packages/tools/src/index.ts'),
      '@group-agent/engine': path.resolve(__dirname, 'packages/engine/src/index.ts'),
      '@group-agent/adapter-mock': path.resolve(__dirname, 'packages/adapters/mock/src/index.ts'),
      '@group-agent/adapter-feishu': path.resolve(__dirname, 'packages/adapters/feishu/src/index.ts'),
      '@group-agent/adapter-wecom': path.resolve(__dirname, 'packages/adapters/wecom/src/index.ts'),
      '@group-agent/adapter-dingtalk': path.resolve(__dirname, 'packages/adapters/dingtalk/src/index.ts'),
      '@group-agent/adapter-wechat': path.resolve(__dirname, 'packages/adapters/wechat-unofficial/src/index.ts')
    }
  },
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node'
  }
});
