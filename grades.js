'use strict';

// Serialized by Puppeteer and executed in Chromium. Keep this function standalone.
function gradesDOM() {
  const table = document.querySelector('table.decorated.stretch.newSchemaGradesByStudentTable');
  if (!table) throw new Error('Grades table missing; session expired or page layout changed');
  const rows = [...table.querySelectorAll('tbody tr.studentRow')];
  if (!rows.length) throw new Error('Grades subject rows missing; page layout changed');

  return rows.map(row => {
    const userId = row.getAttribute('data-user_id');
    const subjectId = row.getAttribute('data-subject_id');
    const cells = [...row.querySelectorAll(':scope > td')];
    const subject = cells[1] && (cells[1].innerText || '').trim();
    if (!userId || !subjectId || cells.length < 3 || !subject) {
      throw new Error('Grades subject identity/cells missing; page layout changed');
    }

    // Letter grades can be plain boxes alongside clickable +/nb grades. Read both,
    // once, in document order. Nested styling spans must not duplicate a grade.
    const boxes = [...cells[2].querySelectorAll('.grade-box')]
      .filter(node => !node.querySelector('.grade-box'));
    const nodes = [...cells[2].querySelectorAll('.grade-box, a.ocena')].filter(node => {
      if (node.matches('.grade-box')) return boxes.includes(node);
      return !boxes.some(box => box.contains(node) || node.contains(box));
    });
    const values = nodes.map(node => (node.innerText || node.textContent || '').trim()).filter(Boolean);
    const summary = cells[3] ? (cells[3].innerText || '').trim() : '';
    return { id: `grade-${userId}-${subjectId}`, userId, subjectId, subject,
      values: { grades: values, summary } };
  });
}

const PARSER_VERSION = 'all-nodes-v2';

function gradeChanges(snapshots, previousById, parserVersion, initialBaseline = false) {
  return snapshots.flatMap(grade => {
    const previous = previousById(grade.id);
    if (previous?.fingerprint === grade.fingerprint) return [];
    // The first complete snapshot can restore months of previously hidden
    // letter grades. Its event must not claim all these grades are new today.
    return [{ ...grade, ...(previous && parserVersion !== PARSER_VERSION && !initialBaseline
      ? { parserRepair: true } : {}) }];
  });
}

module.exports = { gradesDOM, gradeChanges, PARSER_VERSION };
