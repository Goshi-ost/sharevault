// The deploy script writes js/config.js from the CloudFormation stack outputs.
// To run the front end locally against a deployed stack, copy this file to
// config.js and fill in the values from:  aws cloudformation describe-stacks --stack-name sharevault
export const config = {
  region: 'us-east-1',
  apiUrl: 'https://xxxxxxxxxx.execute-api.us-east-1.amazonaws.com',
  userPoolClientId: 'xxxxxxxxxxxxxxxxxxxxxxxxxx',
  maxFileMB: 100,
};
