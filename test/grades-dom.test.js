'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const puppeteer = require('puppeteer');
const { gradesDOM } = require('../grades');
const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium';
const skip = !fs.existsSync(executablePath) && 'Chromium required; run inside Docker image';
let browser;
test.before(async () => { if (!skip) browser = await puppeteer.launch({ executablePath, headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage'] }); });
test.after(async () => { if (browser) await browser.close(); });
const table = content => `<table class="decorated stretch newSchemaGradesByStudentTable"><tbody>${content}</tbody></table>`;
const row = content => `<tr class="studentRow" data-user_id="fixture" data-subject_id="math"><td>1</td><td>Math</td><td>${content}</td><td></td></tr>`;
async function parse(t, html) {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent(html);
  return page.evaluate(gradesDOM);
}
test('grades: mixed clickable symbols and plain letter boxes preserve every grade in order', { skip }, async t => {
  const result = await parse(t, table(row('<span class="grade-box"><a class="ocena">+</a></span><span class="grade-box">B</span><span class="grade-box"><a class="ocena">nb</a></span><span class="grade-box">W</span>')));
  assert.deepEqual(result, [{ id: 'grade-fixture-math', userId: 'fixture', subjectId: 'math', subject: 'Math',
    values: { grades: ['+', 'B', 'nb', 'W'], summary: '' } }]);
});
test('grades: anchor-only and box-only layouts remain supported', { skip }, async t => {
  const anchor = await parse(t, table(row('<a class="ocena">5</a><a class="ocena">4+</a>')));
  assert.deepEqual(anchor[0].values.grades, ['5', '4+']);
  const boxes = await parse(t, table(row('<span class="grade-box">B-</span><span class="grade-box">W</span>')));
  assert.deepEqual(boxes[0].values.grades, ['B-', 'W']);
});
test('grades: nested boxes and links do not duplicate values; standalone links keep their position', { skip }, async t => {
  const result = await parse(t, table(row('<a class="ocena"><span class="grade-box"><span class="grade-box">B</span></span></a><a class="ocena">+</a><span class="grade-box"><a class="ocena"><span>W</span></a></span>')));
  assert.deepEqual(result[0].values.grades, ['B', '+', 'W']);
});
test('grades: valid subjects with no grades remain in snapshot', { skip }, async t => {
  const result = await parse(t, table(row('')));
  assert.equal(result.length, 1);
  assert.deepEqual(result[0].values.grades, []);
});
test('grades: missing table, subject rows or subject identity fail visibly', { skip }, async t => {
  await assert.rejects(parse(t, '<form>Login</form>'), /Grades table missing/);
  await assert.rejects(parse(t, table('')), /subject rows missing/);
  await assert.rejects(parse(t, table('<tr class="studentRow"><td>1</td><td>Math</td><td></td></tr>')), /identity\/cells missing/);
  await assert.rejects(parse(t, table(row('').replace('<td>Math</td>', '<td></td>'))), /identity\/cells missing/);
});
