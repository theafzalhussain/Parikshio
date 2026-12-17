export const guides = [
  {
    slug: 'pdf-to-online-test',
    label: 'Paper upload',
    title: 'How to turn a PDF into an online test',
    description: 'Convert an existing question paper into a timed online test. Check OCR, match answer keys and verify marks with a sample paper in Parikshio.',
    intro: 'Start with a paper you already use. A PDF with selectable text is easiest to check. If the pages are scans, use clear, upright images and check the extracted text against the original.',
    steps: [
      ['Prepare the paper', 'Number each question once. Keep each option on its own line and place marks in square brackets after the prompt. If two sections restart at question 1, use inline answers to avoid mixing up their keys.'],
      ['Import a copy', 'Open Question papers in the faculty workspace. Upload the PDF or choose Paste text to try the sample below. Use Manual only if you want to keep the supplied key without sending unresolved prompts to Gemini.'],
      ['Reconcile the question bank', 'Compare the question count and total marks with the original. Check decimals, minus signs, underlines and words such as NOT. If a diagram is missing, correct the question before you make it available to students.'],
      ['Run a small trial', 'Open the imported paper, check the highlighted options and set a timer for each item. Try the paper with a test account before inviting the class.']
    ],
    exampleTitle: 'Try a three-mark paper',
    example: `1. Which file is a Word document? [1]
A) notes.xlsx
B) notes.docx
C) notes.pptx
D) notes.jpg
2. The keyboard shortcut for copying text in Windows is ______. [2]
Answer Key:
1-B, 2-Ctrl+C`,
    check: 'The bank should show two questions worth three marks. Check that B is highlighted and that Ctrl+C is accepted. Add valid alternatives such as Ctrl + C if your class uses different spacing.'
  },
  {
    slug: 'live-classroom-quiz',
    label: 'Live assessment',
    title: 'How to run a live classroom quiz with a join code',
    description: 'Set up a live quiz for school or college students, share an exam code, time questions and use response counts to decide what to explain next.',
    intro: 'Use a live quiz when everyone should answer the same question before the class discusses it. A short practice question helps you spot sign-in problems before a scored round.',
    steps: [
      ['Create the session', 'Sign in as faculty, open Live sessions and create a session for the class. Prepare a warm-up and two scored questions in the question bank. Keep the warm-up in a separate practice session if it should not count.'],
      ['Share the code', 'Give students the session code. They can enter it on the Parikshio home page or in their student lobby. Ask them to sign in and wait in the room. Compare the joined count with attendance.'],
      ['Push one item at a time', 'Choose a question, confirm its timer and press Push. The server clock controls the round. Wait for the timer to close before discussing the answer.'],
      ['Use the answer distribution', 'Look at which option attracted the most incorrect answers. Ask a student to explain that choice, then try a similar problem using different numbers.']
    ],
    exampleTitle: 'A two-minute fractions check',
    example: '45 seconds • Which is larger, ⅓ or ¼?\n30 seconds • Discuss the most common choice.\n45 seconds • Which is larger, ⅕ or ⅛?',
    check: 'The answers are ⅓ and ⅕. If students choose the larger denominator twice, draw the same-sized rectangle split into different numbers of equal parts before moving on.'
  },
  {
    slug: 'ai-question-paper-generator',
    label: 'Paper generator',
    title: 'Create a question paper with AI and check its marks',
    description: 'Plan a 20-mark question paper, generate a draft in Parikshio and check difficulty, answer choices and coverage before saving it for your class.',
    intro: 'Decide what students should demonstrate before opening the AI paper generator. A clear split between recall, application and explanation makes the draft easier to evaluate.',
    steps: [
      ['Choose a learning goal', 'For a computer fundamentals test, ask students to identify file types, select the right tool for a task and explain how to organise files. Use the topics your class has already covered.'],
      ['Prepare a marks plan', 'Use the example below as a target. Open AI paper generator and enter the relevant subject, topic and question requirements. Generate a draft, then compare its mix with your plan.'],
      ['Solve the draft yourself', 'Check that each MCQ has one defensible choice. For example, “Which app opens a document?” can have several answers. Asking for the default Word file extension gives a more precise target.'],
      ['Review before saving', 'Replace repetitions and questions that depend on missing images. Confirm the key, marks and time for each item. Save the reviewed paper and open it in the question bank.']
    ],
    exampleTitle: 'A 20-mark computer fundamentals test',
    example: '6 multiple-choice questions × 1 mark = 6\n4 fill-in-the-blank questions × 1 mark = 4\n3 short answers × 2 marks = 6\n1 long answer × 4 marks = 4',
    check: 'Count 14 questions and 20 marks. A four-mark explanation should ask for enough detail to earn all four marks. Write those four criteria down before grading.'
  },
  {
    slug: 'automatic-grading',
    label: 'Answer review',
    title: 'Automatic grading and answer key review for teachers',
    description: 'Learn how to review missing answer keys in bulk, handle blanks and check AI-assisted written scores before sharing online exam results.',
    intro: 'A missing key and a wrong student answer are different situations. Resolve ambiguous questions first so the same rule applies to everyone in the class.',
    steps: [
      ['Choose a review mode', 'Smart automatic checks unresolved choices and blanks twice when Gemini is configured. The second pass sees the options in reverse order. Both passes can make the same mistake. Choose Review before saving for a graded exam, or Manual only to enter keys yourself.'],
      ['Review an existing paper', 'Open the paper or filter the question bank. AI review all works on unresolved items in the current view. Suggest only lets you inspect the proposals first. Use Approve all verified for matching suggestions and Review doubtful for exceptions.'],
      ['Check written answers separately', 'For short and long answers, compare a few student responses with your marking criteria. Check a correct paraphrase, a partial answer and an incorrect answer. Review any AI-assisted marks that miss a valid explanation.'],
      ['Correct a key before releasing results', 'Undo automatic removes automatically saved keys in the current view. Those suggestions can be approved again. Edit a teacher-approved answer directly. Changes can recalculate existing scores, so check the affected results before sharing them.']
    ],
    exampleTitle: 'A two-mark blank',
    example: 'Question • The background picture on a desktop is called _____.\nStudent response • Wallpaper\nBefore a key is available • Pending\nAfter approving wallpaper • 2 / 2',
    check: 'Decide whether “desktop background” is also acceptable for this lesson. If so, add it as another accepted answer. A teacher can also mark a response manually.'
  }
];
