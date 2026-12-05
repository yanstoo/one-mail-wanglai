import { resolve } from "node:path";

import { defineConfig } from "vitest/config";

/**
 * 单元测试只跑前端源码。
 *
 * 仓库里 `thunderbird/test/aggregate.test.cjs` 是 Thunderbird 扩展的 node:test 用例，
 * 由扩展自己的 `node --test` 执行；vitest 默认 include 会把它也捡进来报
 * “No test suite found”，所以这里显式限定范围。
 *
 * 另外不合并 vite.config.ts：那个文件导出的是异步函数，直接 merge 会拿到 Promise，
 * 导致 `@renderer/*` 别名失效。
 */
export default defineConfig({
  resolve: {
    alias: {
      "@renderer": resolve("src"),
    },
  },
  test: {
    include: ["src/**/*.{test,spec}.{ts,tsx}"],
  },
});
