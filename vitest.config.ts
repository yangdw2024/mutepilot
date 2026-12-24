import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
  resolve: {
    alias: {
      '@mutepilot/core': path.resolve(__dirname, 'packages/core/src/index.ts'),
      '@mutepilot/memory': path.resolve(__dirname, 'packages/memory/src/index.ts'),
      '@mutepilot/governance': path.resolve(__dirname, 'packages/governance/src/index.ts'),
      '@mutepilot/tools': path.resolve(__dirname, 'packages/tools/src/index.ts'),
      '@mutepilot/engine': path.resolve(__dirname, 'packages/engine/src/index.ts'),
      '@mutepilot/adapter-mock': path.resolve(__dirname, 'packages/adapters/mock/src/index.ts'),
      '@mutepilot/adapter-feishu': path.resolve(__dirname, 'packages/adapters/feishu/src/index.ts'),
      '@mutepilot/adapter-wecom': path.resolve(__dirname, 'packages/adapters/wecom/src/index.ts'),
      '@mutepilot/adapter-dingtalk': path.resolve(__dirname, 'packages/adapters/dingtalk/src/index.ts'),
      '@mutepilot/adapter-wechat': path.resolve(__dirname, 'packages/adapters/wechat-unofficial/src/index.ts'),
      '@mutepilot/adapter-douyin-mv3': path.resolve(__dirname, 'packages/adapter-douyin-mv3/src/index.ts')
    }
  },
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node'
  }
});
