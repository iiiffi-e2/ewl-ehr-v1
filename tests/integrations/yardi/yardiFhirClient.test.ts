import axios, { AxiosError, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios';

import {
  isUnsupportedFhirResource,
  parsePatientReference,
} from '../../../src/integrations/yardi/yardiFhirClient.js';

describe('parsePatientReference', () => {
  it('extracts patient id from Patient reference', () => {
    expect(parsePatientReference('Patient/5881-2')).toBe('5881-2');
  });

  it('returns bare ids unchanged', () => {
    expect(parsePatientReference('5881-2')).toBe('5881-2');
  });
});

describe('isUnsupportedFhirResource', () => {
  it('recognizes a Yardi invalid-resource response', () => {
    const response = {
      status: 400,
      statusText: 'Bad Request',
      headers: {},
      config: {} as InternalAxiosRequestConfig,
      data: {
        issue: [
          {
            diagnostics:
              'Invalid Resource specified: Encounter. Valid Resources are: Patient, CarePlan, Organization',
          },
        ],
      },
    } as AxiosResponse;
    const error = new AxiosError('Request failed with status code 400', 'ERR_BAD_REQUEST', undefined, undefined, response);

    expect(isUnsupportedFhirResource(error)).toBe(true);
    expect(isUnsupportedFhirResource(new Error('Request failed with status code 400'))).toBe(false);
    expect(axios.isAxiosError(error)).toBe(true);
  });
});
