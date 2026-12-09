import {
  extractYardiCommunityNameFromPatient,
  formatYardiDiagnosisList,
  getYardiConditionTexts,
  getYardiCoverageNames,
  getYardiNormalizedCoverages,
  getYardiPatientContacts,
  getYardiPatientPhone,
  mapYardiFhirBundleToDemographics,
} from '../../../src/integrations/yardi/yardiFhirDemographics.js';
import type { YardiFhirPatientBundle } from '../../../src/integrations/yardi/yardiFhirTypes.js';

function condition(code: string, text: string) {
  return {
    resource: {
      resourceType: 'Condition',
      code: {
        coding: [{ system: 'http://hl7.org/fhir/sid/icd-10-cm', code }],
        text,
      },
    },
  };
}

describe('yardiFhirDemographics', () => {
  const bundle: YardiFhirPatientBundle = {
    patientId: '5881-2',
    patient: {
      resourceType: 'Patient',
      id: '5881-2',
      active: true,
      birthDate: '1967-05-18',
      name: [{ family: 'Adams', given: ['Beatrice'] }],
    },
    encounterBundle: {
      resourceType: 'Bundle',
      entry: [
        {
          resource: {
            resourceType: 'Encounter',
            status: 'in-progress',
            period: { start: '2021-01-17T11:11:00-08:00' },
            type: [{ text: 'Assisted Living' }],
            location: [{ location: { display: 'wzone1, 102, Double A' } }],
          },
        },
      ],
    },
    coverageBundle: {
      resourceType: 'Bundle',
      entry: [
        {
          resource: {
            resourceType: 'Coverage',
            payor: [{ display: 'Medicare Part A' }],
          },
        },
      ],
    },
    conditionBundle: {
      resourceType: 'Bundle',
      entry: [
        {
          resource: {
            resourceType: 'Condition',
            code: { text: 'Hypertension' },
          },
        },
      ],
    },
  };

  it('maps patient and encounter fields into canonical demographics', () => {
    const demographics = mapYardiFhirBundleToDemographics(bundle);

    expect(demographics).toMatchObject({
      externalResidentId: '5881-2',
      firstName: 'Beatrice',
      lastName: 'Adams',
      status: 'active',
      roomNumber: '102',
      bed: 'Double A',
      room: '102 Double A',
      productType: 'Assisted Living',
      onPrem: true,
    });
  });

  it('extracts coverage and condition helper values', () => {
    expect(getYardiCoverageNames(bundle)).toEqual(['Medicare']);
    expect(getYardiConditionTexts(bundle)).toEqual(['Hypertension']);
  });

  it('joins every active condition code and name into Diagnosis1', () => {
    const conditions: YardiFhirPatientBundle = {
      ...bundle,
      conditionBundle: {
        resourceType: 'Bundle',
        entry: [
          condition('J44.9', 'Chronic obstructive pulmonary disease, unspecified'),
          condition('I10', 'Essential (primary) hypertension'),
          condition('K21', 'Gastro-esophageal reflux disease'),
          condition('E78.5', 'Hyperlipidemia, unspecified'),
          condition('G62.9', 'Polyneuropathy, unspecified'),
        ],
      },
    };

    const labels = getYardiConditionTexts(conditions);
    expect(labels).toEqual([
      'J44.9 Chronic obstructive pulmonary disease',
      'I10 Essential (primary) hypertension',
      'K21 Gastro-esophageal reflux disease',
      'E78.5 Hyperlipidemia',
      'G62.9 Polyneuropathy',
    ]);
    expect(formatYardiDiagnosisList(labels)).toBe(
      'J44.9 Chronic obstructive pulmonary disease, I10 Essential (primary) hypertension, K21 Gastro-esophageal reflux disease, E78.5 Hyperlipidemia, G62.9 Polyneuropathy',
    );
  });

  it('assigns Medicare primary and commercial secondary from Yardi Coverage buckets', () => {
    const waylonBundle: YardiFhirPatientBundle = {
      ...bundle,
      patientId: '31533-2',
      patient: {
        name: [{ given: ['Waylon'], family: 'Frost' }],
      },
      coverageBundle: {
        resourceType: 'Bundle',
        total: 3,
        entry: [
          {
            resource: {
              resourceType: 'Coverage',
              id: '31533-2-A',
              subscriberId: '31533',
              payor: [{ display: 'Waylon Frost', reference: 'Patient/31533-2' }],
              class: [
                {
                  type: { coding: [{ code: 'plan' }] },
                  value: '0921921',
                  name: 'Medicare A/B Number',
                },
              ],
            },
          },
          {
            resource: {
              resourceType: 'Coverage',
              id: '31533-2-D',
              subscriberId: '31533',
              payor: [{ display: 'Waylon Frost', reference: 'Patient/31533-2' }],
              class: [
                {
                  type: { coding: [{ code: 'plan' }] },
                  value: 'F24443D',
                  name: 'Prescription drug / Medicare D plan',
                },
                {
                  type: { coding: [{ code: 'group' }] },
                  value: '3838D23G',
                  name: 'Group Number',
                },
              ],
            },
          },
          {
            resource: {
              resourceType: 'Coverage',
              id: '1960-31-E',
              subscriberId: '31533',
              payor: [
                { display: 'Big Insurance Co.', reference: 'Organization/6634-6' },
              ],
              class: [
                {
                  type: { coding: [{ code: 'plan' }] },
                  value: '654453DA3',
                  name: 'Insurance Policy Number',
                },
                {
                  type: { coding: [{ code: 'group' }] },
                  value: 'D73782S1',
                  name: 'Insurance Group Number',
                },
              ],
            },
          },
        ],
      },
    };

    expect(getYardiCoverageNames(waylonBundle)).toEqual(['Medicare', 'Big Insurance Co.']);
    expect(getYardiNormalizedCoverages(waylonBundle)).toMatchObject({
      slot1: {
        name: 'Medicare',
        number: '0921921',
        type: 'Medicare',
      },
      slot2: {
        name: 'Big Insurance Co.',
        number: '654453DA3',
        group: 'D73782S1',
      },
    });
  });

  it('stores a Part D carrier name as primary insurance and the ID Number as the member id', () => {
    const partDOnlyBundle: YardiFhirPatientBundle = {
      ...bundle,
      patientId: '456795-2',
      patient: {
        name: [{ given: ['Alvin'], family: 'Niblett' }],
      },
      coverageBundle: {
        resourceType: 'Bundle',
        entry: [
          {
            resource: {
              resourceType: 'Coverage',
              id: '456795-2-D',
              subscriberId: '456795',
              payor: [{ display: 'Alvin Niblett', reference: 'Patient/456795-2' }],
              class: [
                {
                  type: { coding: [{ code: 'plan' }] },
                  value: 'Humana',
                  name: 'Prescription drug / Medicare D plan',
                },
                {
                  type: { coding: [{ code: 'plan' }] },
                  value: 'H51384533',
                  name: 'ID Number',
                },
              ],
            },
          },
        ],
      },
    };

    expect(getYardiCoverageNames(partDOnlyBundle)).toEqual(['Humana']);
    expect(getYardiNormalizedCoverages(partDOnlyBundle)).toMatchObject({
      slot1: {
        name: 'Humana',
        number: 'H51384533',
        type: 'Medicare',
        group: null,
      },
      slot2: null,
    });
  });

  it('stores Medicare A/B as primary and a Part D carrier as secondary', () => {
    const medicareAndPartDBundle: YardiFhirPatientBundle = {
      ...bundle,
      patientId: '473642-2',
      patient: {
        name: [{ given: ['Patricia'], family: 'Lunn' }],
      },
      coverageBundle: {
        resourceType: 'Bundle',
        entry: [
          {
            resource: {
              resourceType: 'Coverage',
              id: '473642-2-A',
              subscriberId: '473642',
              payor: [{ display: 'Patricia Lunn', reference: 'Patient/473642-2' }],
              class: [
                {
                  type: { coding: [{ code: 'plan' }] },
                  value: '1A89E62WT31',
                  name: 'Medicare A/B Number',
                },
              ],
            },
          },
          {
            resource: {
              resourceType: 'Coverage',
              id: '473642-2-D',
              subscriberId: '473642',
              payor: [{ display: 'Patricia Lunn', reference: 'Patient/473642-2' }],
              class: [
                {
                  type: { coding: [{ code: 'plan' }] },
                  value: 'BLUE CROSS',
                  name: 'Prescription drug / Medicare D plan',
                },
                {
                  type: { coding: [{ code: 'plan' }] },
                  value: 'XCM92003905601',
                  name: 'ID Number',
                },
              ],
            },
          },
        ],
      },
    };

    expect(getYardiCoverageNames(medicareAndPartDBundle)).toEqual(['Medicare', 'BLUE CROSS']);
    expect(getYardiNormalizedCoverages(medicareAndPartDBundle)).toMatchObject({
      slot1: {
        name: 'Medicare',
        number: '1A89E62WT31',
        type: 'Medicare',
        group: null,
      },
      slot2: {
        name: 'BLUE CROSS',
        number: 'XCM92003905601',
        type: 'Medicare',
        group: null,
      },
    });
  });

  it('uses Medicaid as primary when Medicare is absent', () => {
    const medicaidBundle: YardiFhirPatientBundle = {
      ...bundle,
      coverageBundle: {
        resourceType: 'Bundle',
        entry: [
          {
            resource: {
              resourceType: 'Coverage',
              payor: [{ display: 'Resident Name', reference: 'Patient/1' }],
              class: [
                {
                  type: { coding: [{ code: 'plan' }] },
                  value: 'MCD123',
                  name: 'Medicaid Number',
                },
              ],
            },
          },
          {
            resource: {
              resourceType: 'Coverage',
              payor: [{ display: 'Acme Insurance', reference: 'Organization/1' }],
              class: [
                {
                  type: { coding: [{ code: 'plan' }] },
                  value: 'POL999',
                  name: 'Insurance Policy Number',
                },
              ],
            },
          },
        ],
      },
    };

    expect(getYardiNormalizedCoverages(medicaidBundle)).toMatchObject({
      slot1: { name: 'Medicaid Number', number: 'MCD123', type: 'Medicaid' },
      slot2: { name: 'Acme Insurance', number: 'POL999' },
    });
  });

  it('uses two commercial policies when Medicare and Medicaid are absent', () => {
    const commercialBundle: YardiFhirPatientBundle = {
      ...bundle,
      coverageBundle: {
        resourceType: 'Bundle',
        entry: [
          {
            resource: {
              resourceType: 'Coverage',
              payor: [{ display: 'Primary Insurance Co.', reference: 'Organization/1' }],
              class: [
                {
                  type: { coding: [{ code: 'plan' }] },
                  value: 'POL1',
                  name: 'Insurance Policy Number',
                },
              ],
            },
          },
          {
            resource: {
              resourceType: 'Coverage',
              payor: [{ display: 'Secondary Insurance Co.', reference: 'Organization/2' }],
              class: [
                {
                  type: { coding: [{ code: 'plan' }] },
                  value: 'POL2',
                  name: 'Insurance Policy Number',
                },
              ],
            },
          },
        ],
      },
    };

    expect(getYardiNormalizedCoverages(commercialBundle)).toMatchObject({
      slot1: { name: 'Primary Insurance Co.', number: 'POL1' },
      slot2: { name: 'Secondary Insurance Co.', number: 'POL2' },
    });
  });

  it('maps patient telecom and emergency contacts from FHIR Patient.contact', () => {
    const patient = {
      telecom: [{ system: 'phone', value: '2224445555', use: 'mobile' }],
      contact: [
        {
          relationship: [{ text: 'Conservator' }],
          name: { given: ['WRJ'], family: 'Non-Revocable Trust' },
          telecom: [
            { system: 'phone', value: '3335556666', use: 'work' },
            { system: 'email', value: 'wrjtrust@email.com' },
          ],
          address: { city: 'Chicago', state: 'IL', postalCode: '83702' },
        },
        {
          relationship: [{ text: 'Daughter' }],
          name: { given: ['Lydia'], family: 'Frost' },
          telecom: [
            { system: 'phone', value: '5551113333', use: 'mobile' },
            { system: 'email', value: 'lydiaf@email.com' },
          ],
        },
      ],
    };

    expect(getYardiPatientPhone(patient)).toBe('2224445555');
    expect(getYardiPatientContacts(patient)).toEqual([
      {
        name: 'WRJ Non-Revocable Trust',
        relationship: 'Conservator',
        phone: '3335556666',
        email: 'wrjtrust@email.com',
        address: 'Chicago, IL, 83702',
      },
      {
        name: 'Lydia Frost',
        relationship: 'Daughter',
        phone: '5551113333',
        email: 'lydiaf@email.com',
        address: undefined,
      },
    ]);
  });

  it('extracts community name from managingOrganization when encounter lacks serviceProvider', () => {
    expect(
      extractYardiCommunityNameFromPatient({
        managingOrganization: { display: 'EyeWatch Live TEST' },
      }),
    ).toBe('EyeWatch Live TEST');
  });

  it('reads room, bed, care level, and admission date from Patient extensions', () => {
    const demographics = mapYardiFhirBundleToDemographics({
      ...bundle,
      patient: {
        active: true,
        extension: [
          {
            id: 'patient-room',
            url: 'https://example.test/StructureDefinition/patient-room',
            valueString: '117',
          },
          {
            id: 'patient-bed',
            url: 'https://example.test/StructureDefinition/patient-bed',
            valueString: 'Single',
          },
          {
            id: 'patient-carelevel',
            url: 'https://example.test/StructureDefinition/patient-carelevel',
            valueString: 'Assisted Living',
          },
          {
            id: 'patient-admission-date',
            url: 'https://example.test/StructureDefinition/patient-admission-date',
            valueDateTime: '2025-05-30T00:00:00-05:00',
          },
        ],
      },
      encounterBundle: { entry: [] },
    });

    expect(demographics).toMatchObject({
      roomNumber: '117',
      bed: 'Single',
      room: '117 Single',
      productType: 'Assisted Living',
      classification: 'Assisted Living',
      onPrem: true,
      onPremDate: '2025-05-30T00:00:00.000Z',
    });
  });

  it('parses room and bed from a two-part Yardi location display', () => {
    const demographics = mapYardiFhirBundleToDemographics({
      ...bundle,
      encounterBundle: {
        resourceType: 'Bundle',
        entry: [
          {
            resource: {
              resourceType: 'Encounter',
              status: 'in-progress',
              location: [{ location: { display: '102, Double A' } }],
            },
          },
        ],
      },
    });

    expect(demographics).toMatchObject({
      roomNumber: '102',
      bed: 'Double A',
      room: '102 Double A',
    });
  });

  it('does not treat a facility display name as a room number', () => {
    const demographics = mapYardiFhirBundleToDemographics({
      ...bundle,
      encounterBundle: {
        resourceType: 'Bundle',
        entry: [
          {
            resource: {
              resourceType: 'Encounter',
              status: 'in-progress',
              type: [{ text: 'Provision of continuity of care' }],
              location: [{ location: { display: 'EyeWatch Live TEST (eyewatch)' } }],
            },
          },
        ],
      },
    });

    expect(demographics.roomNumber).toBeNull();
    expect(demographics.bed).toBeNull();
    expect(demographics.room).toBeNull();
  });

  it('parses Yardi multi-location encounter assignments', () => {
    const demographics = mapYardiFhirBundleToDemographics({
      ...bundle,
      encounterBundle: {
        resourceType: 'Bundle',
        entry: [
          {
            resource: {
              resourceType: 'Encounter',
              status: 'in-progress',
              type: [{ text: 'Provision of continuity of care' }],
              text: {
                status: 'generated',
                div: '<div xmlns="http://www.w3.org/1999/xhtml"><p><b>Location</b>: First Floor, 100, Double A</p></div>',
              },
              location: [
                { location: { display: 'EyeWatch Live TEST (eyewatch)' } },
                { location: { display: 'First Floor' } },
                { location: { display: '100' } },
                { location: { display: 'Double A' } },
              ],
            },
          },
        ],
      },
    });

    expect(demographics).toMatchObject({
      roomNumber: '100',
      bed: 'Double A',
      room: '100 Double A',
    });
  });
});
