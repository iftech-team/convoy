import assert from "node:assert/strict";

/// The window's frame with no tab column: the sidebar lists the sessions, its
/// buttons go back and forward, and the bars give way in a narrow window.
/// Starts in a project and ends in one, the sidebar shown.
export async function shellFlow(page, { primary, shots, pickRow, openSwitcher }) {
  const shot = async (name) => shots && (await page.waitForTimeout(250), await page.screenshot({ path: `${shots}/${name}.png` }));
  await pickRow("project");
  await page.locator('.header [data-tab="tasks"]').click();
  assert.equal(await page.locator(".tab-item").count(), 0, "no tabs without the column");
  await shot("shell");

  // A session opens from the list, which marks it; ⌘1 opens the first.
  await page.locator('.side-session [data-open="builder"]').click();
  await page.locator('.side-session [data-open="builder"][aria-current="true"]').waitFor();
  await page.locator(".workbench__bar .crumb--session").waitFor();
  const first = await page.locator(".side-session__open").first().getAttribute("data-open");
  await page.keyboard.press(`${primary}+1`);
  await page.locator(`.side-session [data-open="${first}"][aria-current="true"]`).waitFor();
  // The first is pinned, from another project, which opened with it.
  await pickRow("project");

  // Back and forward retrace the pages, and going somewhere new forgets what
  // was ahead.
  await page.locator('.side-session [data-open="builder"]').click();
  await page.locator(".workbench__bar .crumb__muted").click();
  await page.locator('.header [data-tab="docs"]').click();
  await page.locator('.header [data-tab="docs"][aria-selected="true"]').waitFor();
  await page.locator('.nav [data-action="home"]').click();
  await page.locator(".home h1").waitFor();
  await page.locator('.nav [data-action="go-back"]').click();
  await page.locator('.header [data-tab="docs"][aria-selected="true"]').waitFor();
  await page.keyboard.press(`${primary}+BracketLeft`);
  await page.locator('.header [data-tab="docs"][aria-selected="false"]').waitFor();
  await page.keyboard.press(`${primary}+BracketLeft`);
  await page.locator('.side-session [data-open="builder"][aria-current="true"]').waitFor();
  await page.locator('.nav [data-action="go-forward"]').click();
  await page.locator('.nav [data-action="go-forward"]').click();
  await page.locator('.header [data-tab="docs"][aria-selected="true"]').waitFor();
  await page.locator('.header [data-tab="tasks"]').click();
  assert.ok(await page.locator('.nav [data-action="go-forward"]').isDisabled(), "a new place has nothing ahead of it");

  // The other ways to add a task sit behind the button's arrow.
  await page.locator('.header [data-action="new-task-menu"]').click();
  await page.locator('.menu [data-action="import"]').waitFor();
  await page.locator('.menu [data-action="integrations"]').waitFor();
  await page.keyboard.press("Escape");

  // From Home the project's name opens its page, on the section last open, in
  // one press and with no list; the page marks the name as where you are.
  const projectName = page.locator('.switcher [data-project="project"]');
  await page.locator('.nav [data-action="home"]').click();
  await page.locator(".home h1").waitFor();
  assert.equal(await projectName.getAttribute("aria-current"), "false");
  await projectName.click();
  await page.locator('.header [data-tab="tasks"][aria-selected="true"]').waitFor();
  assert.equal(await page.locator(".projects-menu").count(), 0);
  assert.equal(await projectName.getAttribute("aria-current"), "page");
  // The keyboard does the same, and reaches the list from the arrow after it.
  await page.locator('.nav [data-action="home"]').click();
  await projectName.focus();
  await page.keyboard.press("Enter");
  await page.locator('.header [data-tab="tasks"][aria-selected="true"]').waitFor();
  await projectName.focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await page.locator(".projects-menu").waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".projects-menu").waitFor({ state: "detached" });

  // All projects: the list goes by project, a project's name opens it, and
  // picking one in the switcher lists it alone again.
  await openSwitcher();
  await shot("shell-switcher");
  await page.locator('.projects-menu [data-action="all-projects"]').click();
  await page.locator(".switcher", { hasText: "All projects" }).waitFor();
  // Every project is there, one with no sessions too.
  assert.deepEqual(
    await page.locator(".side-caption--project").evaluateAll((all) => all.map((one) => one.dataset.project)),
    await page.evaluate(() => window.mockProjects.map((item) => item.id)),
  );
  await page.locator('.side-caption--project[data-project="project"]').click();
  await page.locator(".header__name", { hasText: "Example" }).waitFor();
  await page.locator(".switcher", { hasText: "All projects" }).waitFor();
  await shot("shell-all");
  await pickRow("project");
  await page.locator(".switcher", { hasText: "Example" }).waitFor();
  assert.equal(await page.locator(".side-caption--project").count(), 0);

  // A task's sessions are together under its name and go by their steps; one
  // of no task is a row of its own. A press folds them, and it stays so.
  await page.evaluate(() => {
    const session = (id, title, extra) => ({ id, project_id: "project", title, agent: "claude", provider_id: "", started: false, running: false, pinned: false, review_of: null, created_at: new Date().toISOString(), ...extra });
    window.mockTasks.push({ id: "sided", project_id: "project", title: "Sort the list", details: "", findings: "", agent: "claude", status: "review", mode: "none", session_id: "sided-build", round: 0, max_rounds: 2, depends_on: [], related: [], skills: [], docs: [] });
    window.mockSessions.push(
      session("sided-build", "Sort the list", { task_id: "sided" }), session("sided-review", "Review: Sort the list", { review_of: "sided-build" }),
      session("sided-qa", "QA: Sort the list", { qa_of: "sided" }), session("sided-own", "Try another order", { task_id: "sided" }),
      session("sided-pinned", "Kept at hand", { task_id: "sided", pinned: true }), session("sided-lone", "No task here"),
    );
    window.emitTauri("tasks:changed", "");
    window.emitTauri("session:changed", "");
  });
  const task = page.locator('.side-task[data-expand="task:sided"]');
  const under = page.locator(".side-task__rows", { has: page.locator('[data-open="sided-build"]') });
  await task.waitFor();
  assert.deepEqual((await under.locator(".side-session__title").allTextContents()).sort(), ["Build", "Review", "Test", "Try another order"]);
  assert.equal(await page.locator('.side-task__rows [data-open="sided-lone"], .side-task__rows [data-open="sided-pinned"]').count(), 0);
  await shot("shell-task");
  await task.click();
  await under.waitFor({ state: "detached" });
  assert.equal(await task.locator(".side-session__meta").textContent(), "4");
  await openSwitcher();
  await page.locator('.projects-menu [data-action="all-projects"]').click();
  await page.locator(".side-caption--project").first().waitFor();
  assert.equal(await task.getAttribute("aria-expanded"), "false", "folded in every list");
  await shot("shell-task-folded");
  await task.click();
  await under.locator('[data-open="sided-review"]').waitFor();
  await pickRow("project");
  await page.evaluate(() => {
    for (const list of [window.mockSessions, window.mockTasks]) list.splice(0, list.length, ...list.filter((item) => !item.id.startsWith("sided")));
    window.emitTauri("tasks:changed", "");
    window.emitTauri("session:changed", "");
  });
  await task.waitFor({ state: "detached" });

  // A row's ⋯ opens the session's menu.
  await page.locator('.side-session[data-menu-session="builder"]').hover();
  await page.locator('.side-session [data-session-more="builder"]').click();
  await page.locator('.menu [data-menu-act="edit"]').waitFor();
  await page.keyboard.press("Escape");

  // Panes are picked from their menu.
  await page.locator('.side-session [data-open="builder"]').click();
  await page.locator('.workbench__bar [data-action="panes-menu"]').click();
  await page.locator('.menu [data-layout="2"]').click();
  await page.locator(".workbench__panes").waitFor();
  await page.locator('.workbench__bar [data-action="panes-menu"]').click();
  await page.locator('.menu [data-layout="1"]').click();
  await page.locator(".workbench__panes").waitFor({ state: "detached" });

  // The shell in the tools panel keeps the keyboard past a button and the
  // palette: what is typed next must not go to the agent.
  const inShell = () => document.activeElement.closest("#shell-host") !== null;
  await page.locator('.workbench__bar [data-tool="toggle"]').click();
  await page.locator('.tools__launcher [data-key="shell"]').click();
  await page.waitForFunction(inShell);
  await page.keyboard.press(`${primary}+k`);
  await page.locator(".palette__row").first().waitFor();
  await page.keyboard.press("Escape");
  await page.waitForFunction(inShell);
  await page.locator('.nav [data-action="toggle-sidebar"]').click();
  await page.waitForFunction(inShell);
  await page.locator('.nav [data-action="toggle-sidebar"]').click();
  await page.locator(".tools .tool-tab__close").click();
  await page.locator('.workbench__bar [data-tool="toggle"]').click();
  await page.locator(".tools").waitFor({ state: "detached" });

  // Narrow, the sections keep their size and nothing runs off the row; the
  // sidebar opens over the page and closes once something is picked.
  await page.locator(".workbench__bar .crumb__muted").click();
  for (const width of [1280, 1000, 901, 900, 860]) {
    await page.setViewportSize({ width, height: 840 });
    await page.waitForFunction((over) => !document.querySelector(".sidebar") === over, width <= 900);
    const row = await page.locator(".header").evaluate((node) => [node.scrollWidth, node.clientWidth]);
    assert.ok(row[0] <= row[1], `the project's row fits at ${width} (${row})`);
    const cut = await page.locator(".tabs").evaluate((node) => node.scrollWidth - node.clientWidth);
    assert.ok(cut <= 0, `every section shows at ${width} (${cut} cut)`);
  }
  await page.locator('.nav [data-action="toggle-sidebar"]').click();
  await page.locator(".sidebar--over").waitFor();
  await shot("shell-narrow");
  await page.locator('.side-session [data-open="builder"]').click();
  await page.locator(".sidebar").waitFor({ state: "detached" });
  await page.setViewportSize({ width: 1280, height: 840 });
  await page.locator(".sidebar").waitFor();
  await pickRow("project");
}
