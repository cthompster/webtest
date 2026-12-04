import { test as base, expect } from '@playwright/test';
import { addTodos } from './helpers';

type TodoFixtures = {
  /** Todos to add before each test. Set per describe block with `test.use({ todos: [...] })`. */
  todos: string[];
  /** Opens the app and adds `todos`. Runs automatically for every test. */
  todoApp: void;
};

export const test = base.extend<TodoFixtures>({
  todos: [[], { option: true }],

  todoApp: [
    async ({ page, todos }, use) => {
      await page.goto('/todomvc');
      await addTodos(page, todos);
      await use();
    },
    { auto: true },
  ],
});

export { expect };
