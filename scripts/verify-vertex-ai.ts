import assert from 'node:assert/strict';
import { generateContentUrlForProvider, requestBodyForProvider } from '../server/gemini';

const developerUrl = generateContentUrlForProvider('developer', '', '', 'gemini-3.8-flash');
assert.equal(
  developerUrl,
  'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent'
);

assert.equal(
  generateContentUrlForProvider('vertex', 'school-project', 'global', 'gemini-3.8-flash'),
  'https://aiplatform.googleapis.com/v1/projects/school-project/locations/global/publishers/google/models/gemini-3.8-flash:generateContent'
);
assert.equal(
  generateContentUrlForProvider('vertex', 'school-project', 'asia-southeast1', 'gemini-3.8-flash'),
  'https://asia-southeast1-aiplatform.googleapis.com/v1/projects/school-project/locations/asia-southeast1/publishers/google/models/gemini-3.8-flash:generateContent'
);

const request = {
  contents: [{ role: 'user', parts: [{ text: 'Generate JSON' }] }],
  generationConfig: {
    responseMimeType: 'application/json',
    responseJsonSchema: { type: 'object', properties: { title: { type: 'string' } } }
  }
};
assert.deepEqual(requestBodyForProvider('developer', request), request);
assert.deepEqual(requestBodyForProvider('vertex', request), {
  contents: request.contents,
  generationConfig: {
    responseMimeType: 'application/json',
    responseSchema: request.generationConfig.responseJsonSchema
  }
});

console.log('Vertex endpoint and structured-schema checks passed.');
