const fs = require('fs');
const axios = require('axios');
const path = require('path');
const env = require('dotenv');
env.config();

async function main() {
  const patientsDir = path.resolve(process.argv[2]);
  console.log(`Uploading patients from directory ${patientsDir} to ${process.env.BULK_BASE_URL}`);

  const patientRegEx = new RegExp('Patient/[^/]*');
  // store uploaded patientIds to be added as members to FHIR Group (across all patients uploaded so far)
  const allPatientIds = [];

  const directoryFiles = fs.readdirSync(patientsDir);

  // upload practitioner/hospital batch bundles first, if present
  directoryFiles
    .filter(file => file.startsWith('practitioner') || file.startsWith('hospital'))
    .forEach(async file => {
      await axios.post(
        `${process.env.BULK_BASE_URL}/`,
        JSON.parse(fs.readFileSync(path.join(patientsDir, file)), 'utf8')
      ),
        { headers: { 'Content-Type': 'application/json+fhir' } };
    });
  console.log('Uploaded practitioner and hospital info.');

  const patientFiles = directoryFiles.filter(
    file =>
      !file.startsWith('practitioner') &&
      !file.startsWith('hospital') &&
      !file.startsWith('group') &&
      !file.startsWith('.DS') &&
      file.endsWith('.json')
  );

  console.log(`Found ${patientFiles.length} patient files.`);

  const padSize = patientFiles.length.toString().length;
  for (let fileIndex = 0; fileIndex < patientFiles.length; fileIndex++) {
    const file = patientFiles[fileIndex];

    console.log(`${(fileIndex + 1).toString().padStart(padSize, ' ')}/${patientFiles.length} ${file}`);
    const fileContents = JSON.parse(fs.readFileSync(path.join(patientsDir, file)), 'utf8');

    const results = await axios.post(`${process.env.BULK_BASE_URL}/`, fileContents, {
      headers: { 'Content-Type': 'application/json+fhir' }
    });

    const location = results.data.entry.find(e => e.response.location.startsWith('/Patient'));
    if (patientRegEx.test(location?.response.location)) {
      allPatientIds.push(location.response.location.replace('/Patient/', ''));
    }
  }
  return 'Patient upload finished';
}

main()
  .then(console.log)
  .catch(err => {
    console.log(`ERROR UPLOADING PATIENTS: ${err.message.toString()}`);
  });
