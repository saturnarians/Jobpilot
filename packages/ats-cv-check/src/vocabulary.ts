/**
 * Skills and tools a job posting can ask for, so the relevancy score counts what an employer screens for and not
 * every word in a posting (docs/features/cv-check.md). Lower case, written as `normalize` leaves text.
 * Spellings of one thing are matched through TERM_GROUPS (k8s = kubernetes), so only one form is needed here.
 *
 * Kept deliberately to skills a person can show on a CV: languages, frameworks, platforms, data, practices and
 * a few business tools. Add to it when a real posting's key skill is missing from the score.
 */
export const SKILLS: readonly string[] = [
  // Languages
  // Never a plain "go", "r", "rest", "spring" or "excel": as words they mean something else too often ("go live", "the rest", "excel at").
  'javascript', 'typescript', 'python', 'java', 'kotlin', 'swift', 'golang', 'rust', 'c#', 'c++', 'php', 'ruby', 'scala', 'elixir', 'dart', 'sql', 'bash',
  'html', 'css', 'sass', 'graphql', 'solidity',
  // Frontend and mobile
  'react', 'react native', 'next.js', 'vue', 'nuxt', 'angular', 'svelte', 'redux', 'tailwind', 'webpack', 'vite', 'flutter', 'android', 'ios', 'expo',
  // Backend
  'node.js', 'express', 'nestjs', 'fastify', 'django', 'flask', 'fastapi', 'spring boot', 'laravel', 'rails', '.net', 'asp.net',
  'rest api', 'restful', 'grpc', 'websocket', 'microservice', 'event-driven', 'oauth', 'openid connect',
  // Data stores and messaging
  'postgresql', 'mysql', 'sqlite', 'mongodb', 'redis', 'elasticsearch', 'dynamodb', 'cassandra', 'kafka', 'rabbitmq', 'bullmq', 'sqs', 'prisma', 'typeorm',
  // Cloud and operations
  'aws', 'google cloud', 'azure', 'docker', 'kubernetes', 'terraform', 'ansible', 'helm', 'linux', 'nginx', 'serverless', 'lambda', 'ci cd', 'github actions',
  'gitlab', 'jenkins', 'prometheus', 'grafana', 'observability', 'monitoring', 'sre', 'devops',
  // Data and AI
  'machine learning', 'deep learning', 'large language model', 'generative ai', 'natural language processing', 'computer vision', 'pytorch', 'tensorflow',
  'scikit-learn', 'pandas', 'numpy', 'spark', 'airflow', 'dbt', 'snowflake', 'bigquery', 'power bi', 'tableau', 'looker', 'microsoft excel', 'spreadsheet', 'statistics',
  'data analysis', 'data engineering', 'etl', 'rag', 'langchain', 'prompt engineering', 'embedding', 'vector database', 'mlops',
  // Practices
  'testing', 'unit testing', 'jest', 'cypress', 'playwright', 'tdd', 'code review', 'system design', 'distributed systems', 'security', 'performance',
  'accessibility', 'agile', 'scrum', 'git', 'api design', 'payment', 'fintech', 'blockchain',
  // Design and product
  'figma', 'ux', 'ui', 'product management', 'user research', 'seo',
];

/** Words that mark a posting's part as wanted, not required. */
export const PREFERRED_HEADING = /\b(nice to have|nice-to-have|bonus|preferred|desirable|good to have|a plus|plus points|extra credit|would be great|ideally)\b/i;
export const REQUIRED_HEADING = /\b(requirements?|required|must[- ]haves?|what you('ll| will)? need|what we('re| are) looking for|qualifications|you have|you bring|about you|skills|minimum)\b/i;
