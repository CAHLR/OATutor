import React from 'react';
import { LocalizationConsumer } from '../../util/LocalizationContext';
import PageProblem from './PageProblem';

const PageProblemWrapper = (props) => (
  <LocalizationConsumer>
    {({ setLanguage }) => <PageProblem {...props} setLanguage={setLanguage} />}
  </LocalizationConsumer>
);

export default PageProblemWrapper;
