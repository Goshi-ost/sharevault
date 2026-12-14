<#
  Deletes everything deploy.ps1 created, including every stored file and log.
    .\teardown.ps1 [-StackName sharevault] [-Region us-east-1]
#>
param(
  [string]$StackName = 'sharevault',
  [string]$Region = $(if ($env:AWS_REGION) { $env:AWS_REGION } else { 'us-east-1' })
)
$ErrorActionPreference = 'Stop'

$answer = Read-Host "Delete stack '$StackName' in $Region and ALL files and download logs in it? Type the stack name to confirm"
if ($answer -ne $StackName) { Write-Host 'Cancelled.'; exit 1 }

$outputs = @{}
(aws cloudformation describe-stacks --stack-name $StackName --region $Region --query 'Stacks[0].Outputs' --output json |
  Out-String | ConvertFrom-Json) | ForEach-Object { $outputs[$_.OutputKey] = $_.OutputValue }

# CloudFormation cannot delete non-empty buckets, so empty them first.
foreach ($bucket in @($outputs.FilesBucketName, $outputs.SiteBucketName)) {
  if ($bucket) { aws s3 rm "s3://$bucket" --recursive --region $Region | Out-Null }
}
aws cloudformation delete-stack --stack-name $StackName --region $Region
Write-Host 'Waiting for the stack to delete (CloudFront takes several minutes)...'
aws cloudformation wait stack-delete-complete --stack-name $StackName --region $Region
$account = aws sts get-caller-identity --query Account --output text
aws s3 rb "s3://$StackName-artifacts-$account-$Region" --force --region $Region | Out-Null
Write-Host 'Done.'
