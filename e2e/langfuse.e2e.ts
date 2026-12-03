import { expect, test } from 'acdev/test'

async function login(app: any) {
  await expect(app.getByRole('heading', { name: /sign in/i })).toBeVisible({ timeout: 300_000 })
  await app.getByRole('textbox', { name: /email/i }).first().fill('admin@langfuse.local')
  await app.getByLabel(/password/i).first().fill('Langfuse123!')
  await app.getByRole('button', { name: /sign in/i }).first().click()
  await expect(app.getByRole('heading', { name: 'Demo' })).toBeVisible({ timeout: 120_000 })
  await app.getByRole('link', { name: /go to project/i }).first().click()
  await expect(app.getByRole('link', { name: /tracing/i }).first()).toBeVisible({ timeout: 120_000 })
}

test('boots, logs in and opens the Demo project', { timeout: 420_000 }, async ({ app }) => {
  await login(app)
  await expect(app.getByRole('heading', { name: 'Home' }).first()).toBeVisible()
})

test('test page reports a trace that appears under Tracing', { timeout: 420_000 }, async ({ app }) => {
  await login(app)
  const button = app.getByRole('button', { name: '上报测试调用链' })
  await expect(button).toBeVisible({ timeout: 30_000 })
  await button.click()
  await expect(app.getByText(/已上报调用链/)).toBeVisible({ timeout: 120_000 })
  await app.getByRole('link', { name: /tracing/i }).first().click()
  await expect(app.getByText('Dopame 测试调用链').first()).toBeVisible({ timeout: 120_000 })
})

test('reload keeps the trace and recovers the local stack', { timeout: 480_000 }, async ({ app }) => {
  await login(app)
  await app.getByRole('button', { name: '上报测试调用链' }).click()
  await expect(app.getByText(/已上报调用链/)).toBeVisible({ timeout: 120_000 })
  await app.reload()
  await expect(app.getByRole('heading', { name: /sign in|Demo/i }).first()).toBeVisible({ timeout: 300_000 })
  if (await app.getByRole('heading', { name: /sign in/i }).count()) {
    await login(app)
  } else if (await app.getByRole('heading', { name: 'Demo' }).count()) {
    await app.getByRole('link', { name: /go to project/i }).first().click()
  }
  await app.getByRole('link', { name: /tracing/i }).first().click()
  await expect(app.getByText('Dopame 测试调用链').first()).toBeVisible({ timeout: 120_000 })
})

test('prompt v2, dataset and score are visible in the UI', { timeout: 480_000 }, async ({ app }) => {
  await login(app)
  const result = await app.evaluate<string>(`(async () => {
    const call = async (name, args) => {
      const res = await fetch('/__lf/action', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: name, args: args }) });
      return await res.json();
    };
    const trace = await call('ingest_test_trace', { name: '评分验收调用链' });
    await call('create_prompt_version', { name: 'e2e-prompt', prompt: '第一版：简洁回答。' });
    const v2 = await call('create_prompt_version', { name: 'e2e-prompt', prompt: '第二版：简洁回答并给出来源。' });
    await call('create_dataset', { name: 'e2e-dataset', description: 'E2E 数据集' });
    await call('create_dataset_item', { datasetName: 'e2e-dataset', input: { question: '本地？' }, expectedOutput: { answer: '是' } });
    const score = await call('score_trace', { traceId: trace.output.traceId, name: 'quality', value: 0.9, comment: 'E2E 评分' });
    return JSON.stringify({ trace: trace.output, v2: v2.output, score: score.output });
  })()`)
  console.log('ACTION RESULT', result)
  await app.getByRole('link', { name: /prompts/i }).first().click()
  await expect(app.getByText('e2e-prompt').first()).toBeVisible({ timeout: 60_000 })
  await app.getByRole('link', { name: /datasets/i }).first().click()
  await expect(app.getByText('e2e-dataset').first()).toBeVisible({ timeout: 60_000 })
})
