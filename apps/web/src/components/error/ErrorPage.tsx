import React from 'react';
import { Container, Alert, Button, type ButtonProps } from 'react-bootstrap';
import { useTranslation } from 'react-i18next';
import { Link, type LinkProps } from 'react-router-dom';

interface ErrorPageProps {
  message?: string;
}

// react-bootstrap types `as` as an HTML tag name only, but renders components too.
const LinkButton = Button as unknown as React.ComponentType<
  Omit<ButtonProps, 'as'> & LinkProps & { as: typeof Link }
>;

const ErrorPage: React.FC<ErrorPageProps> = ({ message }) => {
  const { t } = useTranslation();
  
  return (
    <Container className="mt-5">
      <Alert variant="danger">
        <Alert.Heading>{t('ERROR_OCCURRED')}</Alert.Heading>
        <p>{message || t('ORGANIZATION_NOT_FOUND')}</p>
        <hr />
        <div className="d-flex justify-content-end">
          <LinkButton as={Link} to="/" variant="outline-danger">
            {t('BACK_TO_HOME')}
          </LinkButton>
        </div>
      </Alert>
    </Container>
  );
};

export default ErrorPage; 